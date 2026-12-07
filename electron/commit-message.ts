/**
 * Commit message drafting for the main process.
 *
 * Builds a bounded diff context, asks the bundled agent-core for a one-shot
 * completion (`--complete`), and parses the reply. This module never imports
 * provider auth and never speaks to a provider directly; agent-core owns the
 * route and credentials. It also never executes Git: the command formatter is
 * text only.
 */
import { spawn } from "node:child_process";
import { formatGitCommitCommand } from "../shared/commit-message.js";
import type { SuggestCommitResult } from "../shared/types.js";
import { exportStubReason, unifiedFileDiff } from "./worldlines/export.js";

export { formatGitCommitCommand };
export type { SuggestCommitResult };

/** Diff context sent to the model, capped in UTF-8 bytes. */
export const MAX_COMMIT_DIFF_BYTES = 24 * 1024;
/** Hard cap on the completion child's stdout; exceeding it fails closed. */
export const MAX_COMPLETION_STDOUT_BYTES = 256 * 1024;
/** Keep only this much stderr for error reporting. */
export const MAX_COMPLETION_STDERR_BYTES = 8 * 1024;
const TRUNCATED_DIFF_MARKER = "... (truncated diff)\n";
const MAX_SUBJECT_CHARS = 72;

export interface CommitDiffFile {
  relPath: string;
  before: string | null;
  after: string | null;
  status: "created" | "modified" | "deleted";
}

export interface CommitMessageDraft {
  subject: string;
  body: string;
}

/** Deterministic code-unit path order (never locale-dependent). */
function compareRelPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The longest whole-codepoint prefix of `text` within `maxBytes` UTF-8. */
function utf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  // Never split a surrogate pair.
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function commitDiffSection(file: CommitDiffFile): string {
  const beforeLabel = file.before === null ? "/dev/null" : `a/${file.relPath}`;
  const afterLabel = file.after === null ? "/dev/null" : `b/${file.relPath}`;
  const header = `diff --git a/${file.relPath} b/${file.relPath}\n--- ${beforeLabel}\n+++ ${afterLabel}\n`;
  if (exportStubReason(file)) return `${header}[binary or large file]\n`;
  const hunks = unifiedFileDiff(file.before, file.after);
  return hunks.length > 0 ? `${header}${hunks.join("\n")}\n` : `${header}[no textual changes]\n`;
}

/**
 * A bounded, deterministic diff summary for the completion prompt. Files are
 * ordered by path; binary or oversized files become stubs; the total stays
 * within `maxBytes` UTF-8 bytes and ends with a truncation marker when capped.
 */
export function buildCommitDiffContext(
  files: readonly CommitDiffFile[],
  maxBytes = MAX_COMMIT_DIFF_BYTES,
): string {
  const ordered = [...files].sort((a, b) => compareRelPath(a.relPath, b.relPath));
  let out = "";
  let used = 0;
  for (const file of ordered) {
    const section = commitDiffSection(file);
    const size = Buffer.byteLength(section, "utf8");
    if (used + size <= maxBytes) {
      out += section;
      used += size;
      continue;
    }
    const markerBytes = Buffer.byteLength(TRUNCATED_DIFF_MARKER, "utf8");
    const sectionBudget = maxBytes - used - markerBytes;
    if (sectionBudget > 0) {
      const prefix = utf8Prefix(section, sectionBudget);
      out += prefix;
      used += Buffer.byteLength(prefix, "utf8");
    }
    out += utf8Prefix(TRUNCATED_DIFF_MARKER, maxBytes - used);
    return out;
  }
  return out;
}

const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function cleanCommitOutput(raw: string): string {
  return raw
    .replace(ANSI_OSC, "")
    .replace(ANSI_CSI, "")
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL_CHARS, "");
}

function unwrapOuterFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

/**
 * Parse a model reply into a commit draft: JSON (`{subject, body}`) or plain
 * text (first non-empty line is the subject, the rest is the body). ANSI
 * escapes and control characters are stripped first.
 */
export function parseCommitMessageOutput(raw: string): CommitMessageDraft {
  const cleaned = unwrapOuterFence(cleanCommitOutput(raw));
  let subject = "";
  let body = "";
  let fromJson = false;
  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (
      parsed !== null
      && typeof parsed === "object"
      && !Array.isArray(parsed)
      && typeof (parsed as { subject?: unknown }).subject === "string"
    ) {
      const record = parsed as { subject: string; body?: unknown };
      subject = record.subject;
      body = typeof record.body === "string" ? record.body : "";
      fromJson = true;
    }
  } catch {
    /* plain text */
  }
  if (!fromJson) {
    const lines = cleaned.split("\n");
    const first = lines.findIndex((line) => line.trim() !== "");
    if (first < 0) throw new Error("commit message output is empty");
    subject = lines[first]!;
    // Keep the body's own lines; runs of blank lines collapse to one.
    body = lines
      .slice(first + 1)
      .join("\n")
      .replace(/^\n+/, "")
      .replace(/\n{3,}/g, "\n\n")
      .trimEnd();
  }
  const line = subject.replace(/\s+/g, " ").trim().slice(0, MAX_SUBJECT_CHARS).trimEnd();
  if (!line) throw new Error("commit message subject is empty");
  return { subject: line, body: body.trim() };
}

export interface CommitCompletionSpawn {
  pid?: number;
  stdin: {
    write(chunk: string): boolean;
    end(): void;
    on?(event: "error", cb: (err: Error) => void): void;
  };
  stdout: { on(event: "data", cb: (chunk: Buffer) => void): void };
  stderr: { on(event: "data", cb: (chunk: Buffer) => void): void };
  on(event: "close", cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
  kill(signal?: NodeJS.Signals): boolean;
}

type CompletionLaunch = (
  cmd: string,
  args: string[],
  options: { env: Record<string, string | undefined>; stdio: ["pipe", "pipe", "pipe"] },
) => CommitCompletionSpawn;

function defaultLaunch(cmd: string, args: string[], options: { env: Record<string, string | undefined>; stdio: ["pipe", "pipe", "pipe"] }): CommitCompletionSpawn {
  return spawn(cmd, args, options) as unknown as CommitCompletionSpawn;
}

const COMMIT_SYSTEM = [
  "You write concise Git commit messages for a code change.",
  'Reply with JSON only: {"subject":"...","body":"..."}.',
  "The subject is imperative and at most 72 characters; the body explains why and may be empty.",
].join(" ");

function commitPrompt(context: string, recentSubjects: readonly string[]): string {
  const recent = recentSubjects.map((s) => s.trim()).filter(Boolean).slice(0, 10);
  const recentBlock = recent.length > 0 ? recent.map((s) => `- ${s}`).join("\n") : "(none)";
  return [
    "Recent commit subjects:",
    recentBlock,
    "",
    "Diff of the changed files:",
    context || "(no textual diff)",
    "",
    "Write the commit message for these changes.",
  ].join("\n");
}

function parseCompletionStdout(raw: string): { ok: true; text: string } | { ok: false; error: string } {
  const lines = raw.split("\n").map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed: unknown = JSON.parse(lines[i]!);
      if (parsed === null || typeof parsed !== "object") continue;
      const record = parsed as { ok?: unknown; text?: unknown; error?: unknown };
      if (record.ok === true && typeof record.text === "string") return { ok: true, text: record.text };
      if (record.ok === false) {
        return { ok: false, error: typeof record.error === "string" ? record.error : "commit completion failed" };
      }
    } catch {
      /* keep scanning older lines */
    }
  }
  return { ok: false, error: "commit completion returned no JSON result" };
}

/** The clean `error` from a JSON completion failure line, if stderr has one. */
function completionErrorDetail(raw: string): string | null {
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed === null || typeof parsed !== "object") continue;
      const record = parsed as { ok?: unknown; error?: unknown };
      if (record.ok === false && typeof record.error === "string" && record.error.trim()) {
        return record.error.trim();
      }
    } catch {
      /* not JSON; fall back to the raw stderr text */
    }
  }
  return null;
}

/**
 * Ask agent-core for a commit message. Spawns `process.execPath` on the
 * bundled core with `--complete`; failures, timeouts, and aborts resolve to
 * `{ ok: false }` instead of throwing.
 */
export async function suggestCommitMessage(opts: {
  coreBinary: string;
  baseEnv: Record<string, string | undefined>;
  files: readonly CommitDiffFile[];
  recentSubjects?: readonly string[];
  model?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  launch?: CompletionLaunch;
}): Promise<SuggestCommitResult> {
  const context = buildCommitDiffContext(opts.files);
  const payload = JSON.stringify({
    system: COMMIT_SYSTEM,
    prompt: commitPrompt(context, opts.recentSubjects ?? []),
  });
  const env: Record<string, string | undefined> = {
    ...opts.baseEnv,
    ELECTRON_RUN_AS_NODE: "1",
  };
  const model = opts.model?.trim();
  if (model && model.includes("/")) env.TERMINA_CORE_MODEL = model;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const launch = opts.launch ?? defaultLaunch;

  let child: CommitCompletionSpawn;
  try {
    child = launch(process.execPath, [opts.coreBinary, "--complete"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  return await new Promise<SuggestCommitResult>((resolve) => {
    let stdout = "";
    let stdoutBytes = 0;
    let stderr = "";
    let stderrBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: SuggestCommitResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const kill = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const onAbort = () => {
      kill();
      finish({ ok: false, error: "commit message request aborted" });
    };
    if (opts.signal?.aborted) {
      onAbort();
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      kill();
      finish({ ok: false, error: `commit message request timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_COMPLETION_STDOUT_BYTES) {
        kill();
        finish({ ok: false, error: "commit completion output exceeded limit" });
        return;
      }
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_COMPLETION_STDERR_BYTES) return;
      const text = utf8Prefix(chunk.toString("utf8"), MAX_COMPLETION_STDERR_BYTES - stderrBytes);
      stderr += text;
      stderrBytes += Buffer.byteLength(text, "utf8");
    });
    child.on("error", (error: Error) => finish({ ok: false, error: error.message }));
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      if (code !== 0) {
        const detail = completionErrorDetail(stderr) ?? stderr.trim();
        finish({ ok: false, error: detail || `commit completion exited ${code ?? signal ?? "unknown"}` });
        return;
      }
      const parsed = parseCompletionStdout(stdout);
      if (!parsed.ok) {
        finish(parsed);
        return;
      }
      try {
        const draft = parseCommitMessageOutput(parsed.text);
        finish({ ok: true, subject: draft.subject, body: draft.body });
      } catch (error) {
        finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    });
    try {
      // A stdin write after the child exits surfaces as an async EPIPE event;
      // the close handler owns the result, so swallow it here.
      child.stdin.on?.("error", () => {});
      child.stdin.write(payload);
      child.stdin.end();
    } catch (error) {
      kill();
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
}
