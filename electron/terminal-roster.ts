/**
 * Per-project terminal roster. Main owns when to load and save.
 * This module only validates the on-disk shape and bounds handoff details.
 */
// Use .ts so the source harness can load this module with strip-types.
import { isCoreSessionId } from "../agent-core/session.ts";
import { isRecord } from "../shared/guards.ts";
import { isExternalSessionId } from "./external-cli/session.ts";
import { DISPATCH_OUTCOMES, EXTERNAL_CLIS, type ExternalCli, type PlanTask, type VerifyInfo } from "../shared/types.ts";
import { parseStoredVerify, parseStoredVerifyOutput } from "./main/verify-source.ts";
import { MAX_PLAN_TASK_TEXT, parsePlanTaskCandidate, parsePlanTaskSource } from "./plan-board.ts";

export const MAX_ROSTER_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_ROSTER_HANDOFF_BYTES = 64 * 1024;
/** Handoff tasks per terminal: the board survives restarts, not archives. */
export const MAX_ROSTER_PLAN_TASKS = 50;
const MAX_PLAN_PATHS = 100;
const MAX_PLAN_PATH = 256;
const MAX_ID = 64;
const MAX_PATH = 1024;
const TERM_ID = /^term-[1-9][0-9]{0,5}$/;

export type TerminalRosterEntry = {
  id: string;
  type: "agent" | "shell";
  engine?: "core";
  shell?: string;
  /** User-launched CLI, reopened through its hook-aware launch path. */
  cli?: ExternalCli;
  /** That CLI's conversation id, resumed on restore. */
  cliSession?: string;
  /** Directory the shell was in when the roster was saved. */
  cwd?: string;
  sessionId?: string | null;
  sessionFile?: string | null;
  /** Provider-qualified model the session last used (core resume pin). */
  model?: string;
  /** Handoff plan: task text, paths, and state. Worker assignments never
   *  persist — the restoring side resets active tasks to pending. */
  plan?: Array<Pick<PlanTask, "text" | "paths" | "state" | "dispatchResult" | "candidate" | "source">>;
  /** Last verify verdict for the badge. */
  verify?: VerifyInfo;
  /** Bounded execution output, private to persistence and agent context. */
  verifyOutput?: string;
};

/** Absolute directory string safe to store and spawn from. */
export function isRosterShellCwd(value: string): boolean {
  return isAbsPath(value);
}

function isAbsPath(value: string): boolean {
  if (!value || value.length > MAX_PATH || /[\x00-\x1f]/.test(value)) return false;
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

/** provider/model without whitespace or control characters. The model part
 *  may itself contain slashes; the split is on the first one. */
export function isRosterModel(value: string): boolean {
  if (value.length < 3 || value.length > 200 || /[\x00-\x1f\x7f\s]/.test(value)) return false;
  const cut = value.indexOf("/");
  return cut > 0 && cut < value.length - 1;
}

export function parseRosterPlan(value: unknown): TerminalRosterEntry["plan"] {
  if (!Array.isArray(value)) return undefined;
  const out: NonNullable<TerminalRosterEntry["plan"]> = [];
  for (const item of value) {
    if (out.length >= MAX_ROSTER_PLAN_TASKS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.text !== "string" || !rec.text || rec.text.length > MAX_PLAN_TASK_TEXT || /[\x00-\x1f]/.test(rec.text)) continue;
    if (rec.state !== "pending" && rec.state !== "active" && rec.state !== "done") continue;
    const paths: string[] = [];
    if (Array.isArray(rec.paths)) {
      for (const p of rec.paths) {
        if (paths.length >= MAX_PLAN_PATHS) break;
        if (typeof p === "string" && p && p.length <= MAX_PLAN_PATH && !/[\x00-\x1f]/.test(p)) paths.push(p);
      }
    }
    const result = isRecord(rec.dispatchResult) ? rec.dispatchResult : null;
    const outcome = DISPATCH_OUTCOMES.find((value) => value === result?.outcome);
    const dispatchResult = result && typeof result.workerId === "string" && TERM_ID.test(result.workerId) && outcome
      ? { workerId: result.workerId, outcome, ...(Array.isArray(result.paths) && result.paths.length <= MAX_PLAN_PATHS
        && result.paths.every((path: unknown) => typeof path === "string" && path.length > 0 && path.length <= MAX_PLAN_PATH && !/[\x00-\x1f]/.test(path))
        ? { paths: result.paths as string[] } : {}) } : undefined;
    const candidate = parsePlanTaskCandidate(rec.candidate);
    // Losing an invalid independent-area reference must not turn Retry into a shared-source write.
    if (rec.candidate !== undefined && !candidate) continue;
    const source = parsePlanTaskSource(rec.source);
    out.push({ text: rec.text, paths, state: rec.state, ...(dispatchResult ? { dispatchResult } : {}),
      ...(candidate ? { candidate } : {}), ...(source ? { source } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

export function parseTerminalRoster(raw: unknown): TerminalRosterEntry[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { terminals?: unknown }).terminals)
      ? (raw as { terminals: unknown[] }).terminals
      : null;
  if (!list) return [];
  const out: TerminalRosterEntry[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.type !== "agent" && rec.type !== "shell") continue;
    if (typeof rec.id !== "string" || rec.id.length > MAX_ID || !TERM_ID.test(rec.id) || seen.has(rec.id)) continue;
    const entry: TerminalRosterEntry = { id: rec.id, type: rec.type };
    // Agent tabs are always core. A stale engine field on disk is ignored.
    if (rec.type === "agent") entry.engine = "core";
    if (rec.type === "shell" && rec.cli !== undefined) {
      const cli = EXTERNAL_CLIS.find((cli) => cli === rec.cli);
      if (!cli) continue;
      entry.cli = cli;
      if (isExternalSessionId(rec.cliSession)) entry.cliSession = rec.cliSession;
    }
    if (rec.type === "shell" && typeof rec.shell === "string" && isAbsPath(rec.shell)) entry.shell = rec.shell;
    if (rec.type === "shell" && typeof rec.cwd === "string" && isAbsPath(rec.cwd)) entry.cwd = rec.cwd;
    if (typeof rec.sessionId === "string" && isCoreSessionId(rec.sessionId)) {
      entry.sessionId = rec.sessionId;
    }
    // The session's own last model, so resume restores it instead of the
    // global last-used one. Entries written before this field exist stay
    // valid without it. Same shape rule as the spawn-time model flag.
    if (entry.type === "agent" && typeof rec.model === "string" && isRosterModel(rec.model)) {
      entry.model = rec.model;
    }
    // Handoff state: the board and the last verdict survive restarts.
    // Entries written before these fields exist stay valid without them.
    if (entry.type === "agent") {
      const plan = parseRosterPlan(rec.plan);
      if (plan) entry.plan = plan;
      const verify = parseStoredVerify(rec.verify);
      if (verify) {
        entry.verify = verify;
        const output = parseStoredVerifyOutput(rec.verifyOutput);
        if (output !== undefined) entry.verifyOutput = output;
      }
    }
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

/**
 * Bound handoff details separately from durable identities. Output tails go
 * first, then other entries' plans, then all plans and verdicts.
 * Refuse identities that cannot be loaded rather than silently dropping tabs.
 */
export function fitTerminalRoster(entries: TerminalRosterEntry[]): TerminalRosterEntry[] {
  const size = (list: TerminalRosterEntry[]): number => Buffer.byteLength(JSON.stringify({ terminals: list }), "utf8") + 1;
  if (size(entries) <= MAX_ROSTER_HANDOFF_BYTES) return entries;
  const bare = entries.map(({ plan: _plan, verify: _verify, verifyOutput: _output, ...rest }) => rest);
  const identityBytes = size(bare);
  if (identityBytes > MAX_ROSTER_FILE_BYTES) {
    throw new Error(`Terminal roster identities exceed the ${MAX_ROSTER_FILE_BYTES}-byte file limit`);
  }
  const budget = Math.min(MAX_ROSTER_FILE_BYTES, identityBytes + MAX_ROSTER_HANDOFF_BYTES);
  if (size(entries) <= budget) return entries;
  const withoutOutput = entries.map(({ verifyOutput: _output, ...rest }) => rest);
  if (size(withoutOutput) <= budget) return withoutOutput;
  const stripped = withoutOutput.map((entry, i) =>
    i === 0 ? entry : { ...entry, plan: undefined },
  );
  if (size(stripped) <= budget) return stripped;
  return bare;
}

/**
 * Live persist tabs win. Failed restores stay on the roster so a later
 * launch can retry them. Live identities take precedence over duplicates.
 */
export function composeTerminalRoster(
  live: TerminalRosterEntry[],
  unrestored: TerminalRosterEntry[],
): TerminalRosterEntry[] {
  const out: TerminalRosterEntry[] = [];
  const seen = new Set<string>();
  for (const list of [live, unrestored]) {
    for (const entry of list) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push(entry);
    }
  }
  return out;
}
