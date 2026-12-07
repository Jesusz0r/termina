/**
 * Native OS attention notifications.
 *
 * One owner. Main folds live signals in (`noteActivity`, `noteVerify`,
 * `noteTaskDone`); this class decides whether a notification is warranted
 * (category preference, window focus, E2E/test suppression, OS support),
 * applies requestId de-duplication and a per-target cooldown, and hands copy
 * plus a click target to the injected presenter. It imports no Electron and
 * touches no files, so unit tests exercise it without real popups.
 *
 * Copy never carries sidecar paths, write leases, or core protocol: it is
 * built only from the project name, terminal id, verify verdict, and task text.
 */
import { evictOldest } from "../shared/evict-oldest.js";
import type {
  AgentActivityReason,
  AgentActivityView,
  DispatchOutcome,
  VerifyInfo,
} from "../shared/types.js";

/** Blocked reasons that are worth interrupting the user for. */
const ATTENTION_BLOCKED_REASONS = [
  "permission-required",
  "stalled",
  "tool-error-loop",
  "lease-wait",
  "exited-mid-run",
] as const;

type AttentionBlockedReason = (typeof ATTENTION_BLOCKED_REASONS)[number];

export type AttentionReason =
  | `blocked:${AttentionBlockedReason}`
  | "verify:pass"
  | "verify:fail"
  | "verify:timeout"
  | "task:completed"
  | "task:failed";

/** Where a click should land. Opaque ids only; resolution stays in main. */
export interface AttentionTarget {
  projectId: string | null;
  projectName: string | null;
  terminalId: string;
  reason: AttentionReason;
  /** Exact Plan Board row for task notifications. */
  taskText?: string | null;
}

export interface AttentionNotification {
  title: string;
  body: string;
  target: AttentionTarget;
  /** Runs the injected target opener. Main wires focus-then-reveal here. */
  onClick(): void;
}

export interface AttentionPreferences {
  notifyOnBlocked: boolean;
  notifyOnVerify: boolean;
  notifyOnTaskDone: boolean;
  notifyOnlyWhenUnfocused: boolean;
}

export interface AttentionNotifierOptions {
  /** Present one notification. Main adapts this to Electron `Notification`. */
  show(notification: AttentionNotification): void;
  /** Open a clicked target. Main focuses the window first, then reveals. */
  openTarget(target: AttentionTarget): void;
  preferences(): AttentionPreferences;
  focused(): boolean;
  supported(): boolean;
  /** True in E2E and test runs, which must never raise OS popups. */
  hidden(): boolean;
  now?(): number;
  cooldownMs?: number;
}

export interface AttentionSource {
  terminalId: string;
  projectId: string | null;
  projectName: string | null;
}

const DEFAULT_COOLDOWN_MS = 15_000;
const MAX_TRACKED = 256;
const MAX_BODY = 140;

function isAttentionBlockedReason(reason: AgentActivityReason): reason is AttentionBlockedReason {
  return (ATTENTION_BLOCKED_REASONS as readonly string[]).includes(reason);
}

/** One line, control characters stripped, bounded. */
function clean(value: string, max = MAX_BODY): string {
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function where(target: AttentionTarget): string {
  const project = target.projectName ? clean(target.projectName, 60) : "";
  return project ? `${project} · ${target.terminalId}` : target.terminalId;
}

function blockedCopy(reason: AttentionBlockedReason, target: AttentionTarget): { title: string; body: string } {
  const at = where(target);
  switch (reason) {
    case "permission-required":
      return { title: "Approval needed", body: `${at} is waiting for your approval.` };
    case "stalled":
      return { title: "Agent stalled", body: `${at} stopped making progress.` };
    case "tool-error-loop":
      return { title: "Agent stuck in an error loop", body: `${at} keeps hitting the same tool error.` };
    case "lease-wait":
      return { title: "Workspace busy", body: `${at} is waiting for the workspace.` };
    case "exited-mid-run":
      return { title: "Agent exited mid-run", body: `${at} exited before the run finished.` };
  }
}

function verifyCopy(state: "pass" | "fail" | "timeout", target: AttentionTarget, verify: VerifyInfo): { title: string; body: string } {
  const command = clean(verify.command ?? "tests", 60);
  const summary = verify.summary ? clean(verify.summary) : "";
  const detail = summary ? `${command} · ${summary}` : command;
  const title = state === "pass" ? "Verify passed" : state === "fail" ? "Verify failed" : "Verify timed out";
  return { title, body: `${where(target)}: ${detail}` };
}

function taskCopy(outcome: "completed" | "failed", target: AttentionTarget): { title: string; body: string } {
  const task = target.taskText ? clean(target.taskText) : "dispatched task";
  return {
    title: outcome === "completed" ? "Plan task finished" : "Plan task failed",
    body: `${where(target)}: ${task}`,
  };
}

function enabled(preferences: AttentionPreferences, reason: AttentionReason): boolean {
  if (reason.startsWith("blocked:")) return preferences.notifyOnBlocked;
  if (reason.startsWith("verify:")) return preferences.notifyOnVerify;
  return preferences.notifyOnTaskDone;
}

export class AttentionNotifier {
  private readonly now: () => number;
  private readonly cooldownMs: number;
  /** Last shown timestamp per `${terminalId}\0${reason}`. */
  private readonly lastShownAt = new Map<string, number>();
  /** Intervention requestIds already considered, insertion-order capped. */
  private readonly seenRequests = new Map<string, true>();
  /** Last blocked reason/request per terminal, so staying blocked does not retrigger. */
  private readonly blocked = new Map<string, { reason: AttentionBlockedReason; requestId: string | null }>();
  private disposed = false;

  constructor(private readonly options: AttentionNotifierOptions) {
    this.now = options.now ?? Date.now;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  }

  /** Fold one semantic activity view. Only blocked transitions notify. */
  noteActivity(source: AttentionSource, view: AgentActivityView): void {
    if (this.disposed) return;
    const previous = this.blocked.get(source.terminalId);
    const reason = view.state === "blocked" && view.reason && isAttentionBlockedReason(view.reason) ? view.reason : null;
    if (!reason) {
      this.blocked.delete(source.terminalId);
      return;
    }
    const requestId = view.intervention?.requestId ?? null;
    this.blocked.set(source.terminalId, { reason, requestId });
    evictOldest(this.blocked, MAX_TRACKED);
    if (previous?.reason === reason && previous.requestId === requestId) return;
    const target: AttentionTarget = {
      projectId: source.projectId,
      projectName: source.projectName,
      terminalId: source.terminalId,
      reason: `blocked:${reason}`,
    };
    this.notify(target, blockedCopy(reason, target), requestId);
  }

  /** Fold one verify verdict. Only terminal pass/fail/timeout notify. */
  noteVerify(source: AttentionSource, verify: VerifyInfo): void {
    if (this.disposed) return;
    if (verify.state !== "pass" && verify.state !== "fail" && verify.state !== "timeout") return;
    const target: AttentionTarget = {
      projectId: source.projectId,
      projectName: source.projectName,
      terminalId: source.terminalId,
      reason: `verify:${verify.state}`,
    };
    this.notify(target, verifyCopy(verify.state, target, verify), null);
  }

  /** Fold one dispatched task settlement. Only completion/failure notify. */
  noteTaskDone(source: AttentionSource, taskText: string | null, outcome: DispatchOutcome): void {
    if (this.disposed) return;
    if (outcome !== "completed" && outcome !== "failed") return;
    const target: AttentionTarget = {
      projectId: source.projectId,
      projectName: source.projectName,
      terminalId: source.terminalId,
      reason: `task:${outcome}`,
      taskText,
    };
    this.notify(target, taskCopy(outcome, target), null);
  }

  dispose(): void {
    this.disposed = true;
    this.lastShownAt.clear();
    this.seenRequests.clear();
    this.blocked.clear();
  }

  private notify(target: AttentionTarget, copy: { title: string; body: string }, requestId: string | null): void {
    const preferences = this.options.preferences();
    if (!enabled(preferences, target.reason)) return;
    if (this.options.hidden() || !this.options.supported()) return;
    if (preferences.notifyOnlyWhenUnfocused && this.options.focused()) return;
    if (requestId) {
      if (this.seenRequests.has(requestId)) return;
      this.seenRequests.set(requestId, true);
      evictOldest(this.seenRequests, MAX_TRACKED);
    }
    const key = `${target.terminalId}\0${target.reason}`;
    const at = this.now();
    const last = this.lastShownAt.get(key);
    if (last !== undefined && at - last < this.cooldownMs) return;
    this.lastShownAt.set(key, at);
    evictOldest(this.lastShownAt, MAX_TRACKED);
    this.options.show({
      title: copy.title,
      body: copy.body,
      target,
      onClick: () => this.options.openTarget(target),
    });
  }
}
