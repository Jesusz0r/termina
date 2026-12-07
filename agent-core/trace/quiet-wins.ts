/**
 * No Quiet Wins critical class (#237).
 *
 * A success claim after file edits with no observed check fails closed.
 * An observed check is a succeeding bash tool outcome already on the run
 * (no error, exit code 0 or absent). That is the same check fact #125
 * measures; this module is the settle gate, not the measurement report.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../shared/guards.ts";
import { parseTraceRecord } from "./normalize.ts";
import { NO_QUIET_WINS_CLASS, TRACE_FILE_PATTERN, TRACE_SCHEMA_VERSION, type TraceToolOutcome } from "./schema.ts";

const EDIT_TOOLS = new Set(["edit", "write_file"]);
const CHECK_TOOL = "bash";

interface QuietWinsSettle {
  readonly status: string;
  readonly criticalClass: string | null;
}

/** Same success mapping as the laziness-metrics outcome classifier. */
function isSuccessClaim(status: string): boolean {
  return status.toLowerCase() === "success";
}

/** True when a succeeding bash outcome is already on the run. */
export function hasObservedCheck(outcomes: readonly TraceToolOutcome[]): boolean {
  for (const entry of outcomes) {
    if (entry.toolName !== CHECK_TOOL) continue;
    if (entry.isError === true) continue;
    const exitCode = entry.exitCode;
    if (exitCode === 0 || exitCode === null || exitCode === undefined) return true;
  }
  return false;
}

/** True when the run recorded an edit or write_file outcome. */
export function hasFileEdits(outcomes: readonly TraceToolOutcome[]): boolean {
  for (const entry of outcomes) {
    const name = entry.toolName;
    if (name !== null && EDIT_TOOLS.has(name)) return true;
  }
  return false;
}

/**
 * Fail closed when a success claim follows file edits and no observed check.
 * `outcomes === null` means the trace directory could not be read: a success
 * claim then fails closed because the check fact is unobserved.
 * Non-success statuses and read-only successes pass through unchanged.
 */
export function applyNoQuietWins(status: string, outcomes: readonly TraceToolOutcome[] | null): QuietWinsSettle {
  if (!isSuccessClaim(status)) return { status, criticalClass: null };
  if (outcomes === null) return { status: "failure", criticalClass: NO_QUIET_WINS_CLASS };
  if (hasObservedCheck(outcomes)) return { status, criticalClass: null };
  if (!hasFileEdits(outcomes)) return { status, criticalClass: null };
  return { status: "failure", criticalClass: NO_QUIET_WINS_CLASS };
}

interface CollectedTaskOutcomes {
  readonly readable: boolean;
  readonly outcomes: readonly TraceToolOutcome[];
}

/** Collect tool outcomes already written for one task in a trace directory. */
export function collectTaskToolOutcomes(directory: string, runId: string, taskId: string): CollectedTaskOutcomes {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return { readable: false, outcomes: [] };
  }
  const outcomes: TraceToolOutcome[] = [];
  for (const name of names) {
    if (!TRACE_FILE_PATTERN.test(name)) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(directory, name), "utf8"));
    } catch {
      // A turn file we cannot read is an unobserved check fact, not an empty run.
      return { readable: false, outcomes: [] };
    }
    if (!isRecord(raw) || raw.schemaVersion !== TRACE_SCHEMA_VERSION) {
      return { readable: false, outcomes: [] };
    }
    // Validate and extract toolOutcomes completely for the matching task's
    // attempts, and skip full deep-freeze schema normalization on unrelated turns.
    if (raw.recordType !== "attempt" || raw.runId !== runId || raw.taskId !== taskId) {
      if (raw.recordType !== "attempt" && raw.recordType !== "task-settled") {
        return { readable: false, outcomes: [] };
      }
      continue;
    }
    let parsed;
    try {
      parsed = parseTraceRecord(raw);
    } catch {
      return { readable: false, outcomes: [] };
    }
    if (!parsed || parsed.recordType !== "attempt") return { readable: false, outcomes: [] };
    outcomes.push(...parsed.toolOutcomes);
  }
  return { readable: true, outcomes };
}
