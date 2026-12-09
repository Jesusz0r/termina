import { randomUUID } from "node:crypto";
import type { AgentIntervention, AgentInterventionChoice } from "../../shared/types.ts";
import type { AgentTui } from "../tui.ts";

type ApprovalSurface = Pick<AgentTui, "active" | "setChoices" | "clearChoices">;
type InterventionEvent =
  | ({ t: "intervention_requested" } & AgentIntervention)
  | ({ t: "intervention_resolved" } & Pick<AgentIntervention, "requestId">);
export type RemoteApprovalWatcher = (requestId: string, onAnswer: (command: string) => void) => () => void;

const MAX_PROMPT_SUMMARY_CHARS = 240;
const MAX_INTERVENTION_CHOICES = 8;

function summarizePrompt(prompt: string): string {
  return prompt.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_PROMPT_SUMMARY_CHARS);
}

function extractChoices(rows: Parameters<AgentTui["setChoices"]>[1]): AgentInterventionChoice[] {
  const choices: AgentInterventionChoice[] = [];
  for (const row of rows) {
    if (choices.length >= MAX_INTERVENTION_CHOICES) break;
    if (typeof row.submit !== "string" || !row.submit.trim()) continue;
    const label = row.name.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 80);
    if (!label) continue;
    choices.push({ id: String(choices.length), label, command: row.submit });
  }
  return choices;
}

/** Owns only the human picker lifetime; callers retain permission policy and queueing. */
export class ApprovalPicker {
  private resolve: ((line: string) => void) | null = null;
  private activeRequestId: string | null = null;
  private activeChoices: ReadonlySet<string> | null = null;

  private readonly surface: () => ApprovalSurface | null;
  private readonly logEvent: (event: InterventionEvent) => void;
  private readonly watchRemote?: RemoteApprovalWatcher;

  constructor(
    surface: () => ApprovalSurface | null,
    logEvent: (event: InterventionEvent) => void,
    watchRemote?: RemoteApprovalWatcher,
  ) {
    this.surface = surface;
    this.logEvent = logEvent;
    this.watchRemote = watchRemote;
  }

  get pending(): boolean { return this.resolve !== null; }

  answer(line: string): boolean {
    if (!this.resolve) return false;
    const resolve = this.resolve;
    this.resolve = null;
    this.activeRequestId = null;
    this.activeChoices = null;
    resolve(line);
    return true;
  }

  /** Programmatic `requestId`-bound resolution (Remote Companion); never matches stale or unoffered commands. */
  answerRemote(requestId: string, command: string): boolean {
    if (!this.resolve || this.activeRequestId !== requestId || !this.activeChoices?.has(command)) {
      return false;
    }
    return this.answer(command);
  }

  cancel(): boolean { return this.answer("/approve deny"); }

  async ask(prompt: string, rows: Parameters<AgentTui["setChoices"]>[1], timeoutMs?: number): Promise<string> {
    const surface = this.surface();
    if (!surface?.active()) return "/approve deny";
    if (this.pending) throw new Error("approval picker is already active");
    const requestId = randomUUID();
    const choices = extractChoices(rows);
    // Prompt/command text reaches the sidecar only when a remote watcher was
    // explicitly wired in (opt-in remote resolution); otherwise the event
    // stays minimal and the secrets remain only in the TUI.
    const promptSummary = this.watchRemote ? summarizePrompt(prompt) : "";
    let requested = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopRemoteWatch: (() => void) | undefined;
    const answer = new Promise<string>((resolve) => { this.resolve = resolve; });
    this.activeRequestId = requestId;
    this.activeChoices = new Set(choices.map((choice) => choice.command));
    try {
      surface.setChoices(prompt, rows);
      this.logEvent({
        t: "intervention_requested",
        requestId,
        kind: "permission",
        since: Date.now(),
        ...(this.watchRemote
          ? {
              ...(promptSummary ? { promptSummary } : {}),
              ...(choices.length > 0 ? { choices } : {}),
              resolvableRemotely: true,
            }
          : {}),
      });
      requested = true;
      stopRemoteWatch = this.watchRemote?.(requestId, (command) => {
        this.answerRemote(requestId, command);
      });
      if (timeoutMs !== undefined) timer = setTimeout(() => this.cancel(), Math.max(0, timeoutMs));
      return await answer;
    } finally {
      clearTimeout(timer);
      stopRemoteWatch?.();
      this.resolve = null;
      this.activeRequestId = null;
      this.activeChoices = null;
      try {
        surface.clearChoices();
      } finally {
        if (requested) this.logEvent({ t: "intervention_resolved", requestId });
      }
    }
  }
}
