/**
 * Types shared between the Electron main process, preload and renderer.
 */

export interface ModifiedFile {
  path: string;
  relPath: string;
  status: "created" | "modified" | "deleted";
}

/** The only identity accepted for renderer-originated file state mutations. */
export interface ProjectWorkspaceRef {
  projectId: string;
  workspaceId: string;
}

export interface ReviewTarget extends ProjectWorkspaceRef {
  terminalId: string;
  generation: number;
  root: string;
}

/** Main-issued capability bound to one renderer document and its main frame. */
export interface RendererIpcCapability {
  windowGeneration: number;
  rendererGeneration: number;
  loadGeneration: number;
  nonce: string;
  processId: number;
  frameRoutingId: number;
}

export interface FileChangedPayload {
  projectId: string;
  workspaceId: string;
  path: string;
  relPath: string;
  /** Present only when the file fits the live-sync budget. Fetch large
   *  files on demand. */
  content?: string;
  status: "created" | "modified";
  /** 1-based lines of the last watcher transition, diffed from the
   *  pre-change cache. Absent on the first touch of a file. */
  changedLines?: number[];
}

export interface ToolTargetPayload {
  projectId: string;
  workspaceId: string;
  path: string;
  relPath: string;
  toolName: string;
}

export interface FileDeletedPayload {
  projectId: string;
  workspaceId: string;
  path: string;
}

/** CLI-driven editor open (main → renderer). `path` is workspace-relative when it stays inside the workspace. */
export interface EditorOpenFileEvent {
  projectId: string;
  workspaceId: string;
  path: string;
  line?: number;
  column?: number;
  focus: boolean;
}

/** CLI-driven preview tab (main → renderer) after the main-side preview opened. */
export interface PreviewOpenTabEvent {
  projectId: string;
  previewId: string;
  url: string;
}

/** Packaged-app update status pushed by main. */
export type AppUpdateState =
  | { status: "disabled"; currentVersion: string }
  | { status: "checking"; currentVersion: string }
  | { status: "current"; currentVersion: string }
  | { status: "available"; currentVersion: string; version: string }
  | { status: "downloading"; currentVersion: string; version: string; percent: number }
  | { status: "ready"; currentVersion: string; version: string }
  | { status: "error"; currentVersion: string; message: string };

export interface ModifiedListPayload {
  instanceId: string;
  files: ModifiedFile[];
}

export interface BusyPayload {
  instanceId: string;
  busy: boolean;
}

/** Semantic run state derived in main from the sidecar tail (issue #291). */
const AGENT_ACTIVITY_STATES = ["idle", "working", "blocked"] as const;
export type AgentActivityState = (typeof AGENT_ACTIVITY_STATES)[number];

/** Short blocked reasons. Never free text. */
const AGENT_ACTIVITY_REASONS = [
  "tool-error-loop",
  "stalled",
  "lease-wait",
  "sidecar-paused",
  "exited-mid-run",
  "permission-required",
  "outcome-unknown",
] as const;
export type AgentActivityReason = (typeof AGENT_ACTIVITY_REASONS)[number];

/** Original CLIs launched in a PTY. Core stays the only worldline engine. */
export const EXTERNAL_CLIS = ["codex", "claude", "grok", "gemini", "muse"] as const;
export type ExternalCli = (typeof EXTERNAL_CLIS)[number];

export interface AgentInterventionChoice {
  id: string;
  label: string;
  command: string;
}

/** A currently displayed human permission picker, not inferred from output or idle. */
export interface AgentIntervention {
  requestId: string;
  kind: "permission";
  /** Producer epoch milliseconds when this picker became available to answer. */
  since: number;
  /** Sanitized one-line prompt shown on remote clients when available. */
  promptSummary?: string;
  /** Exact offered `/approve ...` choices for programmatic remote resolution. */
  choices?: AgentInterventionChoice[];
  /** False for external CLIs whose prompts must be answered inside the PTY. */
  resolvableRemotely?: boolean;
}

export interface AgentActivityView {
  state: AgentActivityState;
  reason: AgentActivityReason | null;
  /** Exact pending picker, or null. Internal blocks and result review are not interventions. */
  intervention: AgentIntervention | null;
}

export const DISPATCH_OUTCOMES = ["completed", "incomplete", "failed", "interrupted"] as const;
export type DispatchOutcome = (typeof DISPATCH_OUTCOMES)[number];

/** External origin of a Plan Board task imported from GitHub. */
export interface PlanTaskSource {
  kind: "github";
  ref: string;
  url: string;
}

/** One task on the Plan Board (parsed from the agent's plan message). */
export interface PlanTask {
  /** The task line text. */
  text: string;
  /** File paths mentioned in the task (relative to its work area). */
  paths: string[];
  state: "pending" | "active" | "done";
  /** Dispatch worker terminal id when this task is assigned. */
  workerId?: string;
  /** Files this worker claimed. Empty when the task is not dispatched. */
  claimed?: string[];
  /** Last finished attempt; separate from a currently running assignment. */
  dispatchResult?: {
    workerId: string;
    outcome: DispatchOutcome;
    /** Observed completed paths, retained for a later Verify. */
    paths?: string[];
  };
  /** Current/last independent attempt. Retained across settlement and restart; retries stay independent. */
  candidate?: { comparisonId: string; label: "A" | "B" };
  /** Worker model from an `@model provider/id` marker. Omit to inherit the owner tab. */
  model?: string;
  /** GitHub issue/PR origin when the task was imported rather than planned. */
  source?: PlanTaskSource;
}

export type PlanCandidateSummary = Pick<WorldlineSummary, "comparisonId" | "label" | "root" | "version" | "state" | "error" | "headStateId">;

export interface PlanPayload {
  instanceId: string;
  tasks: PlanTask[];
}

export type GithubIntakeKind = "issue" | "pr";

/** One review thread or path-scoped checklist item extracted from GitHub. */
export interface GithubIntakeItem {
  index: number;
  text: string;
  paths: string[];
  kind: "review-thread" | "checklist";
  path?: string;
  line?: number;
  author?: string;
}

/** Bounded, sanitized GitHub issue/PR content ready to send or import. */
export interface GithubIntakeBundle {
  bundleId: string;
  kind: GithubIntakeKind;
  owner: string;
  repo: string;
  number: number;
  ref: string;
  url: string;
  title: string;
  state: string;
  author: string;
  body: string;
  commentsCount: number;
  truncated: boolean;
  items: GithubIntakeItem[];
  defaultAction: "terminal" | "plan";
}

export type GithubFetchResult =
  | { ok: true; bundle: GithubIntakeBundle }
  | { ok: false; error: string; needsAuth?: boolean };

export type GithubSendResult =
  | { ok: true; terminalId: string }
  | { ok: false; error: string };

export type GithubImportPlanResult =
  | { ok: true; terminalId: string; imported: number }
  | { ok: false; error: string };

/** One search hit inside a past session file. */
export interface SessionHit {
  /** The session file name (its timestamp is embedded in it). */
  sessionFile: string;
  /** 1-based line number in the session file. */
  line: number;
  /** The matching line, capped. */
  text: string;
  /** One line of context before the hit. */
  before: string;
  /** One line of context after the hit. */
  after: string;
  /** The session start time (from the file name, or mtime for core files). */
  ts: number;
  /** A project file the hit mentions, resolved against disk (when any). */
  filePath?: string;
}

/** One point on the Session Timeline strip. */
export interface TimelineEvent {
  seq: number;
  t: "agent_start" | "agent_settled" | "tool" | "change";
  ts: number;
  toolName?: string;
  /** Canonical absolute path (tool/change events). */
  path?: string;
  relPath?: string;
  /** File content snapshot right after this event (capped; may be absent). */
  content?: string;
  status?: "created" | "modified";
  /** The captured source state of this moment (forkable when set). */
  stateId?: string | null;
  /** The session entry of the tool call (the fork context anchor). */
  entryId?: string | null;
  /** The bridge tool call id (correlates the tool result). */
  toolCallId?: string | null;
  /** The model of the run that produced this moment. */
  model?: string | null;
  /** True when the dot's source state was evicted (no longer forkable). */
  evicted?: boolean;
  /** The run-start store state. Progress diffs this against stateId. */
  runStartStateId?: string | null;
}

/** Last-tool counts for the Timeline strip header (current run). */
export interface TimelinePrefix {
  terminalId: string;
  ok: number;
  error: number;
  open: number;
  /** Live semantic state for this terminal. Additive; idle when omitted. */
  activity?: AgentActivityView;
}

/** On-demand source diff of one forkable timeline moment. */
export interface TimelineProgress {
  ok: boolean;
  seq: number;
  files?: number;
  created?: number;
  modified?: number;
  deleted?: number;
  /** Up to eight changed paths. Never the full tree. */
  paths?: string[];
}

/** The recording state shown outside the dot strip (WORLDLINES §6). */
export type RecorderState = "indexing" | "ready" | "paused" | "degraded" | "budget";

export const VERIFY_RESULT_STATES = ["pass", "fail", "timeout", "cancelled"] as const;
export type VerifyResultState = (typeof VERIFY_RESULT_STATES)[number];
export type VerifyState = "untested" | "running" | "stale" | VerifyResultState;
export interface VerifySource {
  workspaceId: string;
  root: string;
  /** Rust capture's content tree identity, not its time-dependent commit. */
  tree: string;
  revision: number;
  observationEpoch: number;
  generation: number;
}
/** Verify & Iterate: the last test run attached to a terminal. */
export interface VerifyInfo {
  state: VerifyState;
  /** Human label of the detected test command, for example "npm run test". */
  command: string | null;
  /** One-line result summary for the badge. */
  summary: string | null;
  source?: VerifySource;
  /** Historical execution facts survive loss of current source validity. */
  result?: { state: VerifyResultState; exitCode: number | null; startedAt: number; finishedAt: number };
  staleReason?: string;
}

/** Assigned source scope, not a claim about arbitrary process writes. */
export interface WorkAreaSummary {
  workspaceId: string;
  root: string;
  kind: "project" | "candidate";
  comparisonId: string | null;
}

export type WorkAttentionReason =
  | "blocked"
  | "verify-failed"
  | "verify-timeout"
  | "verify-stale"
  | "verify-cancelled"
  | "task-incomplete"
  | "task-failed"
  | "task-interrupted"
  | "worker-unavailable"
  | "pending-review";

/** Navigation only. It never authorizes execution, review acceptance, or promotion. */
export interface WorkSummaryAction {
  kind: "terminal" | "plan" | "evidence";
  terminalId: string;
  generation: number;
  /** Reveal the exact existing Plan Board row, without dispatching it. */
  taskText?: string;
}

/** Main-initiated reveal after a native attention notification is clicked. */
export interface WorkRevealPayload {
  folder: FolderOpenedPayload;
  action: WorkSummaryAction;
}

export interface PlanWorkSummary {
  /** Plan Board identifies tasks by owner terminal and exact task text. */
  task: PlanTask;
  /** Live assignment only; dispatchResult remains historical when this is null. */
  worker: { terminalId: string; generation: number } | null;
  /** Resolved current/last independent area, including after its worker closes. */
  candidate: PlanCandidateSummary | null;
  attention: WorkAttentionReason[];
  nextAction: WorkSummaryAction;
}

export interface TerminalWorkSummary {
  terminalId: string;
  generation: number;
  type: "agent" | "shell";
  model: string | null;
  /** Shell execution is unknown, never inferred idle. */
  activity: AgentActivityView | null;
  workArea: WorkAreaSummary | null;
  verify: VerifyInfo | null;
  /** Cumulative tracked review paths, not Git dirtiness or unread changes. */
  trackedChanges: number;
  tasks: PlanWorkSummary[];
  attention: WorkAttentionReason[];
}

/** Failed retained candidate context; never a fabricated terminal or Plan Board task. */
export interface CandidateRecoverySummary {
  comparisonId: string;
  label: "A" | "B";
  root: string;
  version: number;
  error: string | null;
  /** Comparison-level teardown failures cannot be reopened. */
  recovery: "open" | "discard";
}

/** Small, on-demand projection of one project's canonical owners. No terminal buffers or diffs. */
export interface ProjectWorkSummary {
  projectId: string;
  name: string;
  root: string;
  candidateRecoveries: CandidateRecoverySummary[];
  terminals: TerminalWorkSummary[];
}

/** One factual reason to inspect an open project's work. */
export interface WorkAttentionItem {
  id: string;
  projectId: string;
  terminalId: string;
  generation: number;
  model: string | null;
  taskText: string | null;
  reason: WorkAttentionReason;
  detail: string | null;
  /** Owner context used for navigation, not the retained candidate's mutation authority. */
  workArea: WorkAreaSummary | null;
  /** Exact independent result being inspected, including after its worker closes. */
  candidate?: PlanCandidateSummary;
  action: WorkSummaryAction;
}

export interface WorkOverview {
  projects: Array<ProjectWorkSummary & { working: number; attentionCount: number }>;
  items: WorkAttentionItem[];
}

export type WorkAttentionInspectResult =
  | { ok: true; folder: FolderOpenedPayload; action: WorkSummaryAction }
  | { ok: false; error: string };

/** One lossless, sequenced PTY egress quantum. */
export interface PtyDataPayload {
  id: string;
  /** Generation of the live PTY, never just the reusable tab id. */
  generation: number;
  /** BrowserWindow identity generation. */
  windowGeneration: number;
  /** Renderer document generation (changes on reload/crash recovery). */
  rendererGeneration: number;
  /** Monotonic sequence within one terminal generation. */
  sequence: number;
  data: string;
}

export interface PtyExitPayload {
  id: string;
  generation: number;
  /** BrowserWindow identity generation. */
  windowGeneration: number;
  /** Renderer document generation (changes on reload/crash recovery). */
  rendererGeneration: number;
  /** Ordered sequence in the same PTY ledger as data chunks. */
  sequence: number;
  code: number;
}

/** DECSET 2004 restored once at renderer attach, before PTY replay. */
export interface PtyModesPayload {
  id: string;
  generation: number;
  windowGeneration: number;
  rendererGeneration: number;
  bracketedPasteMode: boolean;
  /** Child enabled modifyOtherKeys or the kitty keyboard protocol. */
  modifierReporting: boolean;
  /** DECSET 1, application cursor keys. */
  applicationCursor: boolean;
}

export interface TerminalCloseResult {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface InstanceSummary {
  id: string;
  /** PTY generation used by the egress handshake and close fence. */
  generation: number;
  cwd: string;
  busy: boolean;
  /** Semantic idle/working/blocked. Keep `busy`; this is additive. */
  activity?: AgentActivityView;
  type: "agent" | "shell";
  /** The agent harness. Unset for shells. */
  engine?: "core";
  shellName?: string;
  /** The workspace this terminal works in ("" when no folder is open). */
  workspaceId: string;
  /** The project tab that owns this terminal. */
  projectId?: string;
  /** True when this terminal runs a dispatched plan task. */
  dispatchWorker?: boolean;
  /** The dispatched task text (for the tab title). */
  dispatchTask?: string;
  /** Main-owned change-review state, replayed during renderer hydration. */
  modified: ModifiedFile[];
  /** Main-owned timeline recorder state, replayed during renderer hydration. */
  recorderState: RecorderState;
  /** Latest capture failure, replayed with the recorder state. */
  recorderDetail?: string | null;
  /** Verify state for agent terminals; null for plain shells. */
  verify?: VerifyInfo | null;
  /** Live agent model, provider-qualified when known; null for shells/unknown. */
  model?: string | null;
  /** Live thinking level; null for shells/unknown. */
  thinkingLevel?: string | null;
  /** Live usage/cache line, formatted by agent-core; null when unknown. */
  usage?: string | null;
}

export interface AgentStatusPayload {
  terminalId: string;
  model: string | null;
  thinkingLevel: string | null;
  usage: string | null;
}

export interface ExplorerEntry {
  name: string;
  /** Absolute path. */
  path: string;
  /** Path relative to the project root. */
  relPath: string;
  type: "file" | "dir";
}

export const THEME_IDS = ["dark", "light", "high-contrast", "atom"] as const;
export type ThemeId = (typeof THEME_IDS)[number];

/** Fallback stack used when a chosen family is missing on the machine. */
const DEFAULT_CODE_FONT_STACK = "'Departure Mono', ui-monospace, 'SF Mono', Menlo, Consolas, monospace";

/** Named families the settings window offers. Empty means the default stack. */
export const CODE_FONT_FAMILIES = [
  "",
  "Departure Mono",
  "SF Mono",
  "Menlo",
  "Monaco",
  "JetBrains Mono",
  "Cascadia Code",
  "Cascadia Mono",
  "Fira Code",
  "IBM Plex Mono",
  "Source Code Pro",
  "Consolas",
  "Courier New",
] as const;

export type CodeFontFamily = (typeof CODE_FONT_FAMILIES)[number];

export function cssFontFamily(family: string): string {
  if (!family) return DEFAULT_CODE_FONT_STACK;
  return `'${family}', ${DEFAULT_CODE_FONT_STACK}`;
}

/** The last path segment, for either POSIX or Windows separators.
 *  Hand-rolled on purpose: this module also bundles into the renderer,
 *  where node:path is unavailable. Do not swap for node:path.basename. */
export function pathBasename(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

export type CanonicalizePath = (absPath: string) => string | Promise<string>;

import {
  DEFAULT_SHORTCUTS,
  type MenuCommand,
  type ShortcutMap,
} from "./commands";
import type { ReviewHunkSpec } from "./review-hunk.js";

export * from "./commands";

export interface AppPreferences {
  theme: ThemeId;
  editorFontSize: number;
  terminalFontSize: number;
  fontFamily: CodeFontFamily;
  wordWrap: boolean;
  minimap: boolean;
  shortcuts: ShortcutMap;
  /** Canonical project roots to reopen on launch, in tab order. Main owns this field. */
  openProjects: string[];
  /** Canonical root of the focused project. Main owns this field. */
  activeProject: string | null;
  /** Show provider-supplied thinking in core terminals. */
  showThinking: boolean;
  /** Open a file in the editor when an agent starts editing it. */
  autoOpenAgentFiles: boolean;
  /** Last-used models, most recent first. Main owns this field. */
  recentModels: RecentModel[];
  /** Last-opened files, most recent first. Main owns this field. */
  recentFiles: RecentFile[];
  /** Last-used reasoning effort for fresh core sessions. Main owns this
   *  field; agent-core owns the level vocabulary and clamps per model. */
  defaultEffort: string | null;
  /** Native OS notification when an agent becomes blocked. Flat on purpose:
   *  preference commits are a shallow spread, so nested objects would drop siblings. */
  notifyOnBlocked: boolean;
  /** Native OS notification when Verify reaches pass, fail, or timeout. */
  notifyOnVerify: boolean;
  /** Native OS notification when a dispatched Plan Board task finishes. */
  notifyOnTaskDone: boolean;
  /** Only notify while the Termina window is not focused. */
  notifyOnlyWhenUnfocused: boolean;
  /** Enable the opt-in Lightweight Remote Companion HTTP/SSE server. */
  companionEnabled: boolean;
  /** Listen on loopback (127.0.0.1 for tailscale serve) or Tailscale IPv4 when available. */
  companionBindMode: CompanionBindMode;
  /** Optional TCP port for Remote Companion (0 chooses an ephemeral port). */
  companionPort: number;
}

export type CompanionBindMode = "loopback" | "tailscale";

export interface CompanionPairingInfo {
  code: string;
  expiresAt: number;
  url: string;
}

export interface CompanionStatus {
  enabled: boolean;
  running: boolean;
  bindMode: CompanionBindMode;
  port: number;
  url: string | null;
  activeSessions: number;
  activePairing: CompanionPairingInfo | null;
  note?: string;
}

/** One remembered model: provider id plus the provider-local model id. */
export interface RecentModel {
  provider: string;
  model: string;
}

/** One remembered file: owning project plus its project-relative path. */
export interface RecentFile {
  projectId: string;
  relPath: string;
}

export type UserPreferencePatch = Partial<Omit<AppPreferences, "openProjects" | "activeProject" | "recentModels" | "recentFiles">>;
export type PreferenceUpdate = { patch: UserPreferencePatch; activateShortcuts: boolean; confirmReset?: boolean };

export function defaultAppPreferences(): AppPreferences {
  return {
    theme: "dark",
    editorFontSize: 13,
    terminalFontSize: 13,
    fontFamily: "",
    wordWrap: false,
    minimap: true,
    shortcuts: { ...DEFAULT_SHORTCUTS },
    openProjects: [],
    activeProject: null,
    showThinking: true,
    autoOpenAgentFiles: true,
    recentModels: [],
    recentFiles: [],
    defaultEffort: null,
    notifyOnBlocked: true,
    notifyOnVerify: true,
    notifyOnTaskDone: false,
    notifyOnlyWhenUnfocused: true,
    companionEnabled: false,
    companionBindMode: "loopback",
    companionPort: 0,
  };
}

/** One recorded run (WORLDLINES §6.5) — metadata only, no blobs. */
export interface RunSummary {
  id: string;
  terminalId: string;
  workspaceId: string;
  /** The app-owned snapshot commit of the run start. */
  startStateId: string | null;
  /** The app-owned snapshot commit of the settled state. */
  settledStateId: string | null;
  /** The effective prompt text, capped. */
  promptText: string | null;
  promptEntryId: string | null;
  promptParentEntryId: string | null;
  settledEntryId: string | null;
  /** The source session file of the run. */
  sessionFile: string | null;
  /** The app-private copy of the session branch. */
  sessionBranchFile: string | null;
  /** A core branch destination whose commit could not be proven. */
  uncertainSessionFile: string | null;
  /** True when Fork Run may offer this run. */
  replayable: boolean;
  /** Why the run is not replayable, when it is not. */
  reason: string | null;
  interrupted: boolean;
  steering: boolean;
  overlap: boolean;
  unownedEdits: number;
  /** The selected model and thinking level of the run. */
  model: string | null;
  thinkingLevel: string | null;
  startedAt: number;
  settledAt: number | null;
}

/** The lifecycle of one candidate (WORLDLINES §6.1). */
export type WorldlineState =
  | "creating"
  | "ready"
  | "running"
  | "settled"
  | "verifying"
  | "promoting"
  | "conflict"
  | "cancelled"
  | "error"
  | "discarding"
  | "discarded"
  | "promoted";

/** One worldline candidate (WORLDLINES §6.1) — metadata only. */
export interface WorldlineSummary {
  id: string;
  comparisonId: string;
  label: "A" | "B";
  role: "reference" | "alternative" | "challenge" | "moment" | "session";
  comparisonBaseStateId: string | null;
  promotionBaseStateId: string | null;
  headStateId: string | null;
  sourceRunId: string | null;
  terminalId: string | null;
  version: number;
  state: WorldlineState;
  error: string | null;
  root: string;
  sessionFile: string | null;
  /** The model of the source run (Candidate B replays it). */
  model: string | null;
  /** The thinking level of the source run. */
  thinkingLevel: string | null;
  /** When the comparison pair started (ms epoch). */
  createdAt: number;
  /** Main-owned evidence state included during project hydration. */
  evidence?: EvidenceSummary;
}

/** One file a candidate changed against its comparison base. */
export interface WorldlineChangedFile {
  /** Path relative to the candidate root. */
  relPath: string;
  status: "created" | "modified" | "deleted";
}

/** A declared dependency difference between base and candidate head. */
export interface DependencyChange {
  file: string;
  added: string[];
  removed: string[];
  changed: string[];
}

/** One measured evidence record for one candidate (WORLDLINES §6.8). */
export interface EvidenceRecord {
  kind: "verify" | "dependencies" | "api" | "footprint" | "benchmark" | "trajectory";
  stateId: string;
  baseStateId: string;
  status: "pass" | "fail" | "unavailable";
  result: Record<string, unknown>;
  reason: string | null;
}

export const CHALLENGE_PROFILES = ["fewer-dependencies", "preserve-api", "simpler-implementation", "performance-first"] as const;
export type ChallengeProfile = (typeof CHALLENGE_PROFILES)[number];

/** The verdict of one fixed challenge profile. */
export interface ProfileVerdict {
  profile: ChallengeProfile;
  winner: "A" | "B" | "tie" | "unavailable";
  reason: string;
  eligibility: Record<string, string>;
}

/** The evidence summary of one comparison (pushed after each run). */
export interface EvidenceSummary {
  comparisonId: string;
  ts: number;
  byCandidate: Record<"A" | "B", EvidenceRecord[]>;
  profiles: ProfileVerdict[];
  error: string | null;
  /** True when a candidate ran again after the evidence (stale). */
  stale?: boolean;
}

export type WorldlineUpdatePayload = { projectId: string; summary: WorldlineSummary };
export type WorldlineRemovedPayload = { projectId: string; comparisonId: string };
export type WorldlineEvidencePayload = { projectId: string; summary: EvidenceSummary };

/** True when a Worldline push belongs to the renderer's visible project. */
export function worldlineEventBelongsToProject(activeProjectId: string | null, event: { projectId: string }): boolean {
  return activeProjectId !== null && event.projectId === activeProjectId;
}

/** Candidate details, computed on demand (WORLDLINES §6.9). */
export interface WorldlineDetails {
  id: string;
  comparisonId: string;
  label: "A" | "B";
  state: WorldlineSummary["state"];
  error: string | null;
  /** Provenance: the source run and the states it compares. */
  sourceRunId: string | null;
  comparisonBaseStateId: string | null;
  promotionBaseStateId: string | null;
  headStateId: string | null;
  model: string | null;
  thinkingLevel: string | null;
  createdAt: number;
  /** Source statistics of the candidate head tree. */
  sourceFiles: number;
  sourceBytes: number;
  /** Files differing from the comparison base (capped; see truncated). */
  changedFiles: WorldlineChangedFile[];
  /** True when changedFiles was truncated before IPC. */
  truncated?: boolean;
  /** Uncapped changed-file count; defaults to changedFiles.length. */
  changedFileCount?: number;
  /** Declared dependency changes (base vs head). */
  dependencies: DependencyChange[];
  /** Age of the candidate pair in ms. */
  ageMs: number;
  /** Unowned edits of the source run (collaborative provenance). */
  unownedEdits: number;
  /** Ignored/generated writes (metadata only). Null when the list could not be computed. */
  ignoredFiles: number | null;
  ignoredBytes: number | null;
  /** Merge conflicts against the current primary source. Null when the check could not run. */
  primaryConflicts: string[] | null;
  /** Why primaryConflicts is unknown, when it is. */
  conflictError?: string | null;
  /** Candidate version this payload was computed for. */
  version: number;
}

export interface FolderOpenedPayload {
  /** Displayed workspace root; the project identity remains projectRoot. */
  cwd: string;
  projectId: string;
  workspaceId: string;
  projectRoot: string;
  primaryWorkspaceId: string;
  /** Monotonic main-side project activation epoch. */
  activationGeneration: number;
  /** Exact main-admitted terminal to display, or an empty project context. */
  terminal: { id: string; generation: number } | null;
  /** True when the agent has no provider in auth.json or in the process environment. */
  needsLogin: boolean;
}

export type ProjectActivateResult =
  | { ok: true; folder: FolderOpenedPayload }
  | { ok: false };

export interface LoginHintPayload {
  needsLogin: boolean;
}

export interface ProjectListItem {
  id: string;
  cwd: string;
  workspaceId: string;
  active: boolean;
  terminals: number;
  needsLogin: boolean;
  /** Current main-side project activation epoch at listing time. */
  activationGeneration: number;
}

export type TerminalPasteResult =
  | { ok: true; kind: "text"; text: string }
  | { ok: true; kind: "image"; count: number; queued: boolean; text?: string }
  | { ok: false; error: string };

/** Callers of file:search; each owns a cancellation generation in main. */
export type FileSearchSource = "quick-open" | "filter";

/** Callers of content:search; each owns a cancellation generation in main. */
export type ContentSearchSource = "modal" | "explorer";

/** One content-search hit: 1-based line/column with a bounded preview. */
export interface ContentHit {
  relPath: string;
  line: number;
  column: number;
  /** Windowed line preview. The match is inside this string, not always at the start. */
  text: string;
  /** UTF-16 offset of the match inside `text`. */
  matchOffset: number;
  /** UTF-16 length of the visible match inside `text`. */
  matchLength: number;
}

export interface UnsavedConfirmResult {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
  discardDraftTokens?: string[];
}

export type EditorFileResult =
  | { ok: true; path: string; readOnly: boolean; content: string; recoveredDraft?: string; deleted?: boolean; recoveryDiskError?: string; recoverySaveBlocked?: boolean; changedLines?: number[] }
  | { ok: true; path: string; readOnly: boolean; preview: "image" | "pdf"; version: number }
  | { ok: false; path: string; error: string };

/** Where a commit-message draft reads its diff from. */
export type SuggestCommitTarget =
  | { kind: "terminal"; terminalId: string }
  | { kind: "worldline"; comparisonId: string; label: "A" | "B" };

export type SuggestCommitResult =
  | { ok: true; subject: string; body: string }
  | { ok: false; error: string };

// ---- live web preview & visual inspector ----

/** Native view bounds in device-independent pixels, scaled by the window zoom. */
export interface WebPreviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

export type WebPreviewViewport = "desktop" | "mobile";

/** One preview tab's main-owned state, pushed on every change. */
export interface WebPreviewState {
  previewId: string;
  projectId: string;
  url: string;
  title: string;
  loading: boolean;
  errorCount: number;
  inspecting: boolean;
  canSend: boolean;
  sendHint?: string;
}

/** An element picked by the inspector, staged for confirmation. */
export interface WebPreviewPickedElement {
  previewId: string;
  selector: string;
  tag: string;
  text: string;
  rect: { x: number; y: number; width: number; height: number };
  url: string;
  hasScreenshot: boolean;
}

export type WebPreviewOpenResult =
  | { ok: true; previewId: string; url: string }
  | { ok: false; error: string };

export interface WebPreviewSendResult {
  ok: boolean;
  /** True only when the PNG was attached as pending agent media. */
  attachedImage: boolean;
  error?: string;
}

export interface TerminaBridge {
  // push events (main → renderer)
  onPtyData(cb: (e: PtyDataPayload) => void): () => void;
  onPtyExit(cb: (e: PtyExitPayload) => void): () => void;
  onPtyModes(cb: (e: PtyModesPayload) => void): () => void;
  onMenuCommand(cb: (cmd: { command: MenuCommand }) => void): () => void;
  onToolTarget(cb: (p: ToolTargetPayload) => void): () => void;
  onFileChanged(cb: (p: FileChangedPayload) => void): () => void;
  onFileDeleted(cb: (p: FileDeletedPayload) => void): () => void;
  onEditorOpenFile(cb: (event: EditorOpenFileEvent) => void): () => void;
  onModifiedList(cb: (p: ModifiedListPayload) => void): () => void;
  onBusy(cb: (p: BusyPayload) => void): () => void;
  onAgentStatus(cb: (p: AgentStatusPayload) => void): () => void;
  onPlanUpdate(cb: (p: PlanPayload) => void): () => void;
  onTimelineEvent(cb: (p: { terminalId: string; event: TimelineEvent }) => void): () => void;
  /** Push: dots whose source states were evicted (budget). */
  onTimelineEvict(cb: (p: { terminalId: string; seqs: number[] }) => void): () => void;
  /** Push: timeline cleared for a fresh session (e.g. /clear). */
  onTimelineClear(cb: (p: { terminalId: string }) => void): () => void;
  /** Push: last-tool counts for the Timeline header. */
  onTimelinePrefix(cb: (p: TimelinePrefix) => void): () => void;
  /** Push: the recorder state of a terminal's timeline. */
  onRecorderState(cb: (p: { terminalId: string; state: RecorderState; detail?: string | null }) => void): () => void;
  onVerifyState(cb: (p: { terminalId: string; verify: VerifyInfo }) => void): () => void;
  onFolderOpened(cb: (e: FolderOpenedPayload) => void): () => void;
  onLoginHint(cb: (e: LoginHintPayload) => void): () => void;
  onInstances(cb: (list: InstanceSummary[]) => void): () => void;
  /** Main asks the renderer to save every dirty model (run-start preflight). */
  onFlushRequest(cb: (p: { requestId: string; writerId: string; projectId: string; workspaceId: string }) => void): () => void;
  /** Main asks the renderer to confirm dirty buffers before project close or quit. */
  onUnsavedConfirm(cb: (p: { requestId: string; projectId: string | null }) => void): () => void;
  onEditorRecoveryRefresh(cb: (p: { projectId: string | null; error: string }) => void): () => void;
  onUpdateState(cb: (state: AppUpdateState) => void): () => void;
  /** Push: reveal the resolved target of a clicked native attention notification. */
  onWorkReveal(cb: (p: WorkRevealPayload) => void): () => void;

  // terminals (agent = core TUI, shell = a real shell like zsh)
  createTerminal(opts?: { type?: "agent" | "shell"; shell?: string; engine?: "core"; cli?: ExternalCli; fromTerminalId?: string; projectId?: string }): Promise<{ ok: boolean; id?: string; error?: string }>;
  getShells(): Promise<{ name: string; path: string }[]>;
  /** Complete the renderer-side pane hydration fence for this PTY generation. */
  readyTerminal(id: string, generation: number): void;
  /** Retire one PTY sequence after xterm has consumed it. */
  acknowledgePtyData(payload: Pick<PtyDataPayload, "id" | "generation" | "windowGeneration" | "rendererGeneration" | "sequence">): void;
  /** Report the selected pane for native actions; main validates ownership and generation. */
  selectTerminal(id: string, generation: number): Promise<ProjectActivateResult>;
  closeTerminal(id: string, generation: number): Promise<TerminalCloseResult>;
  writeTerminal(id: string, data: string): Promise<void>;
  resizeTerminal(id: string, cols: number, rows: number): Promise<void>;
  getInstances(): Promise<InstanceSummary[]>;
  writeClipboard(text: string): Promise<{ ok: boolean; error?: string }>;
  readClipboard(): Promise<string>;
  editClipboard(command: "copy" | "cut" | "paste"): Promise<void>;
  /** Paste into a terminal. Core tabs attach clipboard images as files. */
  pasteTerminal(id: string): Promise<TerminalPasteResult>;
  /** Drop Finder files into a terminal. Core tabs attach images; others paste quoted paths. */
  dropTerminalFiles(id: string, files: readonly File[]): Promise<TerminalPasteResult>;

  // Verify & Iterate
  runVerify(terminalId: string): Promise<{ ok: boolean; error?: string }>;
  cancelVerify(terminalId: string): Promise<{ ok: boolean; error?: string }>;

  // Settings
  getPreferences(): Promise<AppPreferences>;
  updatePreferences(update: PreferenceUpdate): Promise<AppPreferences>;
  setKeyboardShortcuts(shortcuts: ShortcutMap): Promise<ShortcutMap>;
  /** Tell main whether a core TUI owns keyboard focus, so the menu blanks the Ctrl+P / Ctrl+R accelerators it would otherwise steal. */
  setTerminalFocus(focused: boolean): Promise<void>;

  // Session Timeline
  getTimeline(terminalId: string): Promise<TimelineEvent[]>;
  /** Last-tool counts for the Timeline header (current run). */
  getTimelinePrefix(terminalId: string): Promise<TimelinePrefix>;
  /** Source diff of one forkable moment versus its run start. On demand. */
  getTimelineProgress(terminalId: string, seq: number): Promise<TimelineProgress>;
  /** The current run's plan tasks (Plan Board). */
  getPlan(terminalId: string): Promise<PlanTask[]>;
  /** Factual project/task context without heavy history or renderer notification state. */
  getWorkOverview(): Promise<WorkOverview>;
  inspectWorkAttention(id: string): Promise<WorkAttentionInspectResult>;
  /** Inspect a live terminal generation's current verdict and bounded historical output. */
  getVerifyReport(terminalId: string, generation: number): Promise<string | null>;
  /** Full-text search over the project's past sessions. */
  searchSessions(query: string): Promise<{ hits: SessionHit[]; error?: string }>;
  /** Fuzzy file search over the active project tree (quick open, explorer filter). */
  searchFiles(query: string, source?: FileSearchSource): Promise<{ entries: Array<{ relPath: string; matches?: number[] }>; truncated?: boolean }>;
  /** Tell main a file was opened, so it leads the next empty Quick Open. */
  recordRecentFile(projectId: string, relPath: string): Promise<void>;
  /** Content search over the active project tree (modal jump-to, explorer results). */
  searchContent(pattern: string, source?: ContentSearchSource): Promise<{ hits: ContentHit[]; truncated?: boolean; error?: string }>;

  // Worldlines: run records
  /** The recorded runs of a terminal (or every terminal). */
  getRuns(terminalId?: string): Promise<RunSummary[]>;
  /** Detect the test command of a terminal (its own cwd when given). */
  detectTest(terminalId?: string): Promise<{ command: string; label: string } | null>;
  /** Candidate details for one card, computed on demand. */
  getWorldlineDetails(comparisonId: string, label: "A" | "B"): Promise<{ ok: boolean; details?: WorldlineDetails; error?: string }>;
  /** Read one candidate file from its isolated tree. */
  getWorldlineFile(comparisonId: string, label: "A" | "B", relPath: string): Promise<{ ok: boolean; content?: string; error?: string }>;
  /** Read one file from the comparison base (shared by A and B). */
  getWorldlineBaseFile(comparisonId: string, relPath: string): Promise<{ ok: boolean; content?: string; error?: string }>;
  /** The renderer's answer to a flush request. */
  reportFlush(requestId: string, result: { ok: boolean; failed: string[] }): Promise<void>;
  /** The renderer's answer to an unsaved-buffer confirm (save / discard / cancel). */
  reportUnsavedConfirm(requestId: string, result: UnsavedConfirmResult): Promise<void>;
  /** Save a dirty model on behalf of the write-lease holder (the flush).
   *  Pass restore to recreate a missing regular file under that same lease. */
  flushSave(path: string, content: string, writerId: string, owner: ProjectWorkspaceRef, restore?: boolean): Promise<{ ok: boolean; error?: string }>;

  // Worldlines: candidates
  /** The live worldline candidates. */
  getWorldlines(projectId: string): Promise<WorldlineSummary[]>;
  /** Fork a completed run into Candidate A and Candidate B. */
  forkRun(runId: string): Promise<{ ok: boolean; comparisonId?: string; error?: string }>;
  /** Cancel pair creation (all-or-nothing cleanup). */
  cancelWorldline(comparisonId: string): Promise<{ ok: boolean; error?: string }>;
  /** Discard a live comparison. */
  discardWorldline(comparisonId: string): Promise<{ ok: boolean; error?: string }>;
  /** Reopen a candidate's agent terminal. */
  openWorldlineTerminal(comparisonId: string, label: "A" | "B"): Promise<{ ok: boolean; error?: string; terminalId?: string }>;
  /** Fork one candidate from a timeline moment (WORLDLINES §6). */
  forkPoint(terminalId: string, seq: number): Promise<{ ok: boolean; comparisonId?: string; error?: string }>;
  /** Launch the challenger of a completed run (WORLDLINES §6.9). */
  challengeRun(runId: string, profile: ChallengeProfile): Promise<{ ok: boolean; comparisonId?: string; error?: string }>;
  /** Challenge an existing candidate (snapshot as reference + challenger). */
  challengeCandidate(comparisonId: string, label: "A" | "B", profile: ChallengeProfile): Promise<{ ok: boolean; comparisonId?: string; error?: string }>;
  /** Compute evidence for both candidates of a comparison. */
  runEvidence(comparisonId: string): Promise<{ ok: boolean; error?: string }>;
  /** Push: the evidence summary of a comparison changed. */
  onEvidenceUpdate(cb: (e: WorldlineEvidencePayload) => void): () => void;
  /** Promote a candidate into the primary project (WORLDLINES §6.10). */
  promoteWorldline(comparisonId: string, label: "A" | "B", force?: boolean): Promise<{ ok: boolean; error?: string; terminalId?: string; confirm?: string }>;
  exportWorldline(comparisonId: string, label: "A" | "B"): Promise<{ ok: boolean; path?: string; error?: string }>;
  /** Push: one worldline changed. */
  onWorldlineUpdate(cb: (e: WorldlineUpdatePayload) => void): () => void;
  /** Push: a comparison was removed. */
  onWorldlineRemoved(cb: (e: WorldlineRemovedPayload) => void): () => void;
  /** Push: a terminal's run records changed (Fork Run refresh). */
  onWorldlineRunsChanged(cb: (e: { terminalId: string }) => void): () => void;
  /** Push: a promotion opened its primary terminal. */
  onPromotionOpened(cb: (e: { terminalId: string }) => void): () => void;

  // Dispatch (parallel agents)
  /** Dispatch plan tasks to parallel workers. Pass task text to send one row.
   *  Omit model or pass `inherit` to copy the owner tab's `/model`. */
  dispatchRun(terminalId: string, taskText?: string, model?: string): Promise<{ ok: boolean; error?: string; dispatched?: number }>;

  // GitHub intake (issues & PRs)
  githubFetch(projectId: string, refOrUrl: string): Promise<GithubFetchResult>;
  githubSendToTerminal(terminalId: string, bundleId: string, instruction?: string): Promise<GithubSendResult>;
  githubImportToPlan(terminalId: string, bundleId: string, selectedIndices: number[]): Promise<GithubImportPlanResult>;

  // Mine (file ownership)
  /** Mark a file as the user's own (the agent is told not to modify it). */
  setMineFile(path: string, mine: boolean, owner: ProjectWorkspaceRef): Promise<void>;
  /** The absolute paths of the files marked as the user's own. */
  getMineFiles(owner: ProjectWorkspaceRef): Promise<string[]>;
  /** Fetch a snapshot's content on demand (only when a dot is clicked). */
  getTimelineContent(
    terminalId: string,
    seq: number,
  ): Promise<{ ok: boolean; seq: number; path?: string; relPath?: string; content?: string; ts?: number; toolName?: string }>;
  /** Restore only this file from the moment's existing core capture. Keeps the session. */
  restoreTimelineFile(terminalId: string, generation: number, seq: number): Promise<{ ok: boolean; error?: string }>;
  /** Clear the terminal's modified-file list. Main owns the list; the
   *  next change re-adds only files that change after the clear. */
  clearModified(terminalId: string): Promise<{ ok: boolean; error?: string }>;
  reviewBaseline(terminalId: string, path: string): Promise<{ status: "created" | "modified" | "deleted"; baseline: string | null | undefined }>;
  reviewRevert(terminalId: string, path: string): Promise<{ ok: boolean; error?: string }>;
  /** Fold one diff hunk into the review baseline. */
  reviewAcceptHunk(terminalId: string, path: string, hunk: ReviewHunkSpec): Promise<{ ok: boolean; baseline?: string; fullyAccepted?: boolean; error?: string }>;
  /** Restore one diff hunk of the current file from the review baseline. */
  reviewRevertHunk(terminalId: string, path: string, hunk: ReviewHunkSpec): Promise<{ ok: boolean; fullyReverted?: boolean; error?: string }>;
  /** Draft a commit message from a terminal's modified files or a worldline candidate. */
  reviewSuggestCommit(target: SuggestCommitTarget): Promise<SuggestCommitResult>;

  // project / files
  /** One open project tab. */
  projectList(): Promise<ProjectListItem[]>;
  /** Current Git branch name (or detached short OID) for a project's displayed workspace. */
  projectBranch(projectId?: string): Promise<string | null>;
  projectOpen(): Promise<{ cwd: string } | { cancelled: true }>;
  /** Open a project by path (the test suites cannot drive the dialog). */
  projectOpenPath(cwd: string): Promise<{ cwd: string } | { cancelled: true }>;
  projectActivate(projectId: string, intent: "entry" | "context"): Promise<ProjectActivateResult>;
  projectClose(projectId: string): Promise<{ ok: boolean; error?: string; cancelled?: boolean }>;
  /** Persist project tab order. `ids` is every open project, in strip order. */
  reorderProjects(ids: string[]): Promise<{ ok: boolean }>;
  /** Persist one project's terminal tab order. `ids` is that project's terminals, in strip order. */
  reorderTerminals(projectId: string, ids: string[]): Promise<{ ok: boolean }>;
  /** Open an http(s) URL in the system browser. */
  openExternal(url: string): Promise<{ ok: boolean; error?: string }>;
  onProjectClosed(cb: (e: { projectId: string; activationGeneration: number }) => void): () => void;
  openFile(path: string, owner: ProjectWorkspaceRef, purpose?: "editor"): Promise<EditorFileResult>;
  claimEditorDraft(path: string, owner: ProjectWorkspaceRef, modelId: string): Promise<{ ok: true; token: string; revision: number } | { ok: false; error: string }>;
  getEditorDrafts(projectId: string): Promise<{ ok: boolean; files: { path: string; owner: ProjectWorkspaceRef }[]; error?: string }>;
  checkpointEditorDraft(token: string, revision: number, content: string | null, owner: ProjectWorkspaceRef): Promise<{ ok: boolean; error?: string }>;
  releaseEditorDraft(token: string, owner: ProjectWorkspaceRef): Promise<void>;
  /** Persist an editor buffer. Pass restore to recreate a missing regular
   *  file (and parents) under the same write lease; ordinary save still
   *  refuses a missing path. */
  saveFile(path: string, content: string, owner: ProjectWorkspaceRef, restore?: boolean): Promise<{ ok: boolean; error?: string }>;

  // live web preview & visual inspector
  previewOpen(owner: ProjectWorkspaceRef, url: string): Promise<WebPreviewOpenResult>;
  previewSetBounds(previewId: string, bounds: WebPreviewBounds): Promise<void>;
  previewNavigate(previewId: string, url: string): Promise<{ ok: boolean; url?: string; error?: string }>;
  previewReload(previewId: string): Promise<{ ok: boolean; error?: string }>;
  previewClose(previewId: string): Promise<void>;
  previewSetInspect(previewId: string, enabled: boolean): Promise<{ ok: boolean; error?: string }>;
  previewSendSelection(previewId: string, terminalId: string, note?: string): Promise<WebPreviewSendResult>;
  onPreviewState(cb: (state: WebPreviewState) => void): () => void;
  onPreviewOpenTab(cb: (event: PreviewOpenTabEvent) => void): () => void;
  onPreviewPicked(cb: (picked: WebPreviewPickedElement) => void): () => void;

  // file explorer
  listDir(owner: ProjectWorkspaceRef, absPath: string): Promise<{ entries: ExplorerEntry[]; error?: string; truncated?: boolean }>;
  createEntry(owner: ProjectWorkspaceRef, relPath: string, kind: "file" | "dir"): Promise<{ ok: boolean; error?: string }>;
  renameEntry(owner: ProjectWorkspaceRef, relPath: string, newName: string): Promise<{ ok: boolean; error?: string }>;
  deleteEntry(owner: ProjectWorkspaceRef, relPath: string): Promise<{ ok: boolean; error?: string }>;
  /** Explorer clipboard paste: copy (or move, for a cut entry) srcRel under
   *  the target directory. Collisions get a " copy" / " copy N" suffix. */
  pasteEntry(owner: ProjectWorkspaceRef, targetDirRel: string, srcRel: string, move: boolean): Promise<{ ok: boolean; error?: string; name?: string }>;
  getUpdateState(): Promise<AppUpdateState>;
  checkUpdate(): Promise<AppUpdateState>;
  installUpdate(): Promise<{ ok: boolean; error?: string }>;
  companionStatus(): Promise<CompanionStatus>;
  companionStartPairing(): Promise<{ ok: true; pairing: CompanionPairingInfo } | { ok: false; error: string }>;
  companionRevokeAll(): Promise<{ ok: true; revoked: number }>;
}
