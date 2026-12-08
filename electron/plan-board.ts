/**
 * Plan Board: what a task is, how it progresses, and which tasks Dispatch
 * may send to workers.
 *
 * A `/plan` turn logs assistant text on the sidecar. Heading and task-line
 * scan lives in `shared/plan-task.ts`. This module turns those lines into
 * task objects and decides how Dispatch claims rows.
 */
import { isAbsolute, relative } from "node:path";
import { planListEntries } from "../shared/plan-task.ts";
import { isRecord } from "../shared/guards.ts";
import type { CanonicalizePath, DispatchOutcome, PlanTask, VerifyInfo } from "../shared/types.ts";

export function parsePlanTaskCandidate(value: unknown): PlanTask["candidate"] | undefined {
  if (!isRecord(value) || typeof value.comparisonId !== "string" || value.comparisonId.length > 64
    || !/^cmp-[1-9][0-9]*$/.test(value.comparisonId) || (value.label !== "A" && value.label !== "B")) return undefined;
  return { comparisonId: value.comparisonId, label: value.label };
}

const MAX_SOURCE_REF = 160;
const MAX_SOURCE_URL = 512;

/** Validate a persisted external task origin. Invalid values are dropped, not the task. */
export function parsePlanTaskSource(value: unknown): PlanTask["source"] | undefined {
  if (!isRecord(value) || value.kind !== "github") return undefined;
  if (typeof value.ref !== "string" || !value.ref || value.ref.length > MAX_SOURCE_REF || /[\x00-\x1f]/.test(value.ref)) return undefined;
  if (typeof value.url !== "string" || !value.url.startsWith("https://") || value.url.length > MAX_SOURCE_URL || /[\x00-\x1f]/.test(value.url)) return undefined;
  return { kind: "github", ref: value.ref, url: value.url };
}

const MAX_PLAN_TASKS = 20;
const MAX_PATHS_PER_TASK = 5;
/** Board and roster share this bound; text carries policy such as @review, so it is never truncated. */
export const MAX_PLAN_TASK_TEXT = 500;

export const MAX_DISPATCH_WORKERS = 3;

/** Minimum schedule interval: background ticks must not hot-loop workers. */
export const MIN_SCHEDULE_INTERVAL_MS = 5 * 60_000;
/** Scheduler tick: due schedules are checked this often. */
export const SCHEDULE_TICK_MS = 60_000;

const SCHEDULE_EVERY = /@every\s+(\d+)\s*([smhd])\b/i;
const SCHEDULE_AT = /@at\s+(\d{1,2}):(\d{2})\b/;
const PLAN_MODEL_MARKER = /@model\s+(\S+)/i;

/** Review uses the existing file-scoped Dispatch queue and claims. */
export function isReviewTask(task: Pick<PlanTask, "text">): boolean {
  return /(?:^|\s)@review(?=\s|$)/i.test(task.text);
}

export type ScheduleSpec = { kind: "every"; intervalMs: number } | { kind: "at"; hour: number; minute: number };

/**
 * A trailing `@every 30m` / `@at 09:30` marker makes a plan task recurring.
 * First marker wins. Intervals below the minimum are rejected.
 */
export function parseScheduleMarker(text: string): ScheduleSpec | null {
  const every = SCHEDULE_EVERY.exec(text);
  if (every) {
    const amount = Number(every[1]);
    const unit = (every[2] ?? "m").toLowerCase();
    const factor = unit === "s" ? 1000 : unit === "h" ? 3_600_000 : unit === "d" ? 86_400_000 : 60_000;
    const intervalMs = amount * factor;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < MIN_SCHEDULE_INTERVAL_MS) return null;
    return { kind: "every", intervalMs };
  }
  const at = SCHEDULE_AT.exec(text);
  if (at) {
    const hour = Number(at[1]);
    const minute = Number(at[2]);
    if (hour > 23 || minute > 59) return null;
    return { kind: "at", hour, minute };
  }
  return null;
}

/**
 * A trailing `@model provider/id` marker pins that task's dispatch worker.
 * First marker wins. Malformed refs are ignored (inherit the owner tab).
 */
export function parsePlanModelMarker(text: string): string | null {
  const match = PLAN_MODEL_MARKER.exec(text);
  if (!match) return null;
  const raw = match[1]!.trim();
  if (raw.length < 3 || raw.length > 256) return null;
  if (raw.startsWith("/") || raw.endsWith("/")) return null;
  const cut = raw.indexOf("/");
  if (cut < 1) return null;
  if (/[\x00-\x1f]/.test(raw)) return null;
  return raw;
}

/** Model pin for a dispatch worker. `inherit` copies the owner tab. */
export function dispatchWorkerModel(task: PlanTask, ipcModel?: string): string | undefined {
  const raw = ipcModel?.trim() ?? "";
  if (raw === "inherit") return undefined;
  if (raw) return raw;
  return task.model;
}

/** Next run after `fromMs` for a schedule (first `@every` fires immediately). */
export function nextScheduleRun(spec: ScheduleSpec, fromMs: number, first: boolean): number {
  if (spec.kind === "every") return first ? fromMs : fromMs + spec.intervalMs;
  const date = new Date(fromMs);
  const next = new Date(date);
  next.setHours(spec.hour, spec.minute, 0, 0);
  if (next.getTime() <= fromMs) next.setDate(next.getDate() + 1);
  return next.getTime();
}

export async function parsePlanTasks(text: string, cwd: string | null, canonicalize: CanonicalizePath): Promise<PlanTask[]> {
  const tasks: PlanTask[] = [];
  for (const line of planListEntries(text, MAX_PLAN_TASKS)) {
    if (line.body.length > MAX_PLAN_TASK_TEXT) continue;
    const model = parsePlanModelMarker(line.body);
    tasks.push({
      text: line.body,
      paths: await planTaskPaths(line.body, cwd, canonicalize),
      state: "pending",
      ...(model ? { model } : {}),
    });
  }
  return tasks;
}

export interface PlanOwnerFacts {
  available: boolean; primary: boolean; persistent: boolean; agent: boolean;
  dispatchWorker: boolean; busy: boolean;
}

/** Shared owner admission, independent of creation capacity. */
export function planOwnerError(facts: PlanOwnerFacts): string | null {
  if (!facts.available) return "The Plan Board owner is unavailable.";
  if (!facts.agent || !facts.persistent || !facts.primary || facts.dispatchWorker) {
    return "Choose a persistent primary agent Plan Board.";
  }
  if (facts.busy) return "The Plan Board owner is busy.";
  return null;
}

/** Compare all execution-relevant fields, not merely the named row. */
export function samePlanTaskSnapshot(task: PlanTask, snapshot: PlanTask): boolean {
  return task.text === snapshot.text && task.state === snapshot.state && task.model === snapshot.model
    && JSON.stringify(task.candidate) === JSON.stringify(snapshot.candidate)
    && JSON.stringify(task.source) === JSON.stringify(snapshot.source)
    && task.workerId === snapshot.workerId
    && JSON.stringify(task.paths) === JSON.stringify(snapshot.paths)
    && JSON.stringify(task.claimed) === JSON.stringify(snapshot.claimed)
    && task.dispatchResult?.workerId === snapshot.dispatchResult?.workerId
    && task.dispatchResult?.outcome === snapshot.dispatchResult?.outcome
    && JSON.stringify(task.dispatchResult?.paths) === JSON.stringify(snapshot.dispatchResult?.paths);
}

export function markPlanProgress(plan: PlanTask[], relPath: string): boolean {
  if (plan.length === 0 || !relPath) return false;
  let changed = false;
  for (const task of plan) {
    if (task.state === "done" || task.candidate) continue;
    if (!taskMentionsPath(task, relPath)) continue;
    if (task.state === "active") continue;
    task.state = "active";
    changed = true;
  }
  return changed;
}

export function taskIsComplete(
  paths: string[],
  successfulPaths: ReadonlySet<string>,
): boolean {
  if (paths.length === 0) return false;
  return paths.every((p) => successfulPaths.has(p));
}

function successfulPlanPaths(touched: ReadonlySet<string>, outcomes: ReadonlyMap<string, "ok" | "error">): Set<string> {
  return new Set([...touched].filter(path => outcomes.get(path) === "ok"));
}

/** Finish one attempt without discarding its edits, provenance, or retryability. */
export function settleDispatchTask(
  task: PlanTask,
  worker: { id: string; touched: ReadonlySet<string>; toolOutcomes: ReadonlyMap<string, "ok" | "error"> },
  end: "settled" | "failed" | "interrupted",
): DispatchOutcome {
  const successfulPaths = successfulPlanPaths(worker.touched, worker.toolOutcomes);
  const outcome: DispatchOutcome = end !== "settled" ? end
    : taskIsComplete(task.paths, successfulPaths) ? "completed"
    : task.paths.some((path) => worker.toolOutcomes.get(path) === "error") ? "failed" : "incomplete";
  task.state = "pending";
  task.dispatchResult = { workerId: worker.id, outcome, ...(outcome === "completed" ? { paths: [...task.paths] } : {}) };
  delete task.workerId;
  delete task.claimed;
  return outcome;
}

export function finalizePlanTasks(
  plan: PlanTask[],
  touched: ReadonlySet<string>,
  outcomes: ReadonlyMap<string, "ok" | "error">,
  verify: VerifyInfo,
  workerId?: string,
): boolean {
  if (verify.state !== "pass" || verify.result?.state !== "pass" || verify.result.exitCode !== 0 || !verify.source) return false;
  const successfulPaths = successfulPlanPaths(touched, outcomes);
  let changed = false;
  for (const task of plan) {
    if (task.state === "done" || task.workerId || (task.candidate && !workerId)) continue;
    if (workerId && task.dispatchResult?.workerId !== workerId) continue;
    const recordedPaths = task.dispatchResult?.outcome === "completed" && task.dispatchResult.paths;
    if (!taskIsComplete(task.paths, successfulPaths)
      && !(recordedPaths && taskIsComplete(task.paths, new Set(recordedPaths)))) continue;
    task.state = "done";
    changed = true;
  }
  return changed;
}

export function findTaskByText(plan: PlanTask[], taskText: string): PlanTask | undefined {
  return plan.find((t) => t.text === taskText);
}

/**
 * A new /plan message replaces agent-planned rows but must not delete tasks
 * imported from GitHub. Matching text keeps the fresh row; extras are capped.
 */
export function mergePlanWithExternalTasks(nextTasks: PlanTask[], previousPlan: PlanTask[], maxTasks = 50): PlanTask[] {
  const merged = [...nextTasks];
  const texts = new Set(merged.map((task) => task.text));
  for (const task of previousPlan) {
    if (task.source === undefined || texts.has(task.text)) continue;
    texts.add(task.text);
    merged.push(task);
  }
  return merged.slice(0, maxTasks);
}

export function reattachDispatchAssignments(
  plan: PlanTask[],
  assignments: Iterable<{ workerId: string; taskText: string }>,
  previousPlan: PlanTask[],
): void {
  for (const task of plan) {
    const previous = findTaskByText(previousPlan, task.text);
    if (previous?.dispatchResult) task.dispatchResult = previous.dispatchResult;
    if (previous?.candidate) task.candidate = { ...previous.candidate };
    if (previous?.state === "done" && JSON.stringify(previous.paths) === JSON.stringify(task.paths)) task.state = "done";
  }
  for (const entry of assignments) {
    const task = findTaskByText(plan, entry.taskText);
    if (!task) continue;
    task.workerId = entry.workerId;
    task.claimed = task.candidate ? [] : [...task.paths];
    if (task.state === "pending") task.state = "active";
  }
}

export async function pickDispatchTasks(opts: {
  plan: PlanTask[];
  remainingSlots: number;
  inFlightPathKeys: ReadonlySet<string>;
  pathKey: (relPath: string) => string | Promise<string>;
  taskText?: string;
}): Promise<{ tasks: PlanTask[]; error?: string }> {
  const { plan, remainingSlots, inFlightPathKeys, pathKey, taskText } = opts;
  if (remainingSlots <= 0) {
    return { tasks: [], error: `at most ${MAX_DISPATCH_WORKERS} dispatch workers run at once` };
  }
  const used = new Set(inFlightPathKeys);
  if (taskText !== undefined) return pickNamedDispatchTask(plan, taskText, used, pathKey);
  return pickScopedDispatchTasks(plan, remainingSlots, used, pathKey);
}

export function formatDispatchBriefing(
  workerId: string,
  assigned: PlanTask,
  jobs: Array<{ task: PlanTask; id: string }>,
): string {
  const lines: string[] = [
    "## Dispatch briefing",
    "",
    "You are one of several agent workers on the same project. Do not edit files claimed by a sibling.",
    "",
    "### Your assignment",
    assigned.text,
  ];
  if (assigned.paths.length > 0) lines.push(`Paths: ${assigned.paths.map((p) => `\`${p}\``).join(", ")}`);
  if (isReviewTask(assigned)) {
    lines.push("", "### Read-only review",
      "Review the claimed files. Local reads and search are available; writes, shell commands, network tools, MCP, and child workers are disabled for this entire session.",
      "Report actionable defects introduced by the changes, with file and line, the failing scenario, and supporting evidence. Read related files for context as needed. Disclose missing comparison context. If none are found, say so and state any limits of the review.",
      "Do not fix files or claim tests ran. The report stays in this worker's terminal; the owner decides what to fix and runs Verify. A review report does not complete implementation tasks.");
  }
  lines.push("", "### Plan");
  for (const job of jobs) lines.push(`- ${job.task.text}`);
  const siblingClaims = siblingClaimPaths(workerId, jobs);
  if (siblingClaims.length > 0) {
    lines.push("", "### Sibling path claims");
    for (const path of siblingClaims) lines.push(`- \`${path}\``);
  }
  return lines.join("\n");
}

async function pickNamedDispatchTask(
  plan: PlanTask[],
  taskText: string,
  used: Set<string>,
  pathKey: (relPath: string) => string | Promise<string>,
): Promise<{ tasks: PlanTask[]; error?: string }> {
  const task = findTaskByText(plan, taskText);
  if (!task) return { tasks: [], error: "that task is not on the plan board" };
  if (dispatchUnavailable(task)) return { tasks: [], error: "that task is already dispatched" };
  if (isReviewTask(task) && task.paths.length === 0) {
    return { tasks: [], error: "Review needs explicit file paths. Use Change Review for a whole-diff review." };
  }
  if ((await pathKeysOf(task, pathKey)).some((k) => used.has(k))) {
    return { tasks: [], error: "that task overlaps a running dispatch" };
  }
  return { tasks: [task] };
}

async function pickScopedDispatchTasks(
  plan: PlanTask[],
  remainingSlots: number,
  used: Set<string>,
  pathKey: (relPath: string) => string | Promise<string>,
): Promise<{ tasks: PlanTask[]; error?: string }> {
  const chosen: PlanTask[] = [];
  for (const task of plan) {
    if (chosen.length >= remainingSlots) break;
    if (dispatchUnavailable(task) || task.paths.length === 0) continue;
    const keys = await pathKeysOf(task, pathKey);
    if (keys.some((k) => used.has(k))) continue;
    for (const k of keys) used.add(k);
    chosen.push(task);
  }
  if (chosen.length === 0) return { tasks: [], error: "no task mentions a file to scope it" };
  return { tasks: chosen };
}

function dispatchUnavailable(task: PlanTask): boolean {
  return Boolean(task.workerId) || task.state === "active" || task.state === "done";
}

async function pathKeysOf(task: PlanTask, pathKey: (relPath: string) => string | Promise<string>): Promise<string[]> {
  return Promise.all(task.paths.map(pathKey));
}

function siblingClaimPaths(workerId: string, jobs: Array<{ task: PlanTask; id: string }>): string[] {
  const claims: string[] = [];
  const seen = new Set<string>();
  for (const job of jobs) {
    if (job.id === workerId) continue;
    for (const path of job.task.paths) {
      if (seen.has(path)) continue;
      seen.add(path);
      claims.push(path);
    }
  }
  return claims;
}

function taskMentionsPath(task: PlanTask, relPath: string): boolean {
  return task.paths.some((p) => relPath === p || relPath.endsWith("/" + p));
}

async function planTaskPaths(body: string, cwd: string | null, canonicalize: CanonicalizePath): Promise<string[]> {
  const paths: string[] = [];
  const stripped = body.replace(PLAN_MODEL_MARKER, " ");
  for (const token of stripped.split(/\s+/)) {
    if (!token || token.startsWith("@model")) continue;
    const clean = await cleanPlanPathToken(token, cwd, canonicalize);
    if (looksLikePath(clean)) paths.push(clean);
  }
  return [...new Set(paths)].slice(0, MAX_PATHS_PER_TASK);
}

export async function cleanPlanPathToken(token: string, cwd: string | null, canonicalize: CanonicalizePath): Promise<string> {
  const isItalicPair = /_$/.test(token);
  // Strip punctuation and markdown emphasis. A leading underscore is a
  // filename (_test.py) unless the token also ends with one (_italic_).
  let clean = token.replace(/[`.,;:!?)"'*_]+$/g, "").replace(/^[`("'*]+/g, "");
  if (isItalicPair) clean = clean.replace(/^_+/, "");
  clean = clean.replace(/\/+$/, "");
  if (isAbsolute(clean) && cwd) {
    const rel = relative(await canonicalize(cwd), await canonicalize(clean));
    if (rel && !rel.startsWith("..")) return rel;
  }
  return clean;
}

/** A token is a file path when it has a slash or a code extension.
 *  Version numbers (0.1.5) and latin abbreviations (e.g.) are not paths. */
export function looksLikePath(token: string): boolean {
  if (!token || token.length > 200) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) return false;
  if (/^v?\d+(?:\.\d+)+$/.test(token)) return false;
  if (/^(?:e\.g|i\.e|vs|etc)\.?$/i.test(token)) return false;
  // GitHub issue/PR refs (owner/repo#123) are not files, even though they contain a slash.
  if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+#\d+$/.test(token)) return false;
  if (token.includes("/")) return !token.endsWith(":");
  return /\.[a-zA-Z][a-zA-Z0-9]{0,4}$/.test(token);
}
