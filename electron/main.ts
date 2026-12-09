/**
 * Electron main process — terminal-first architecture.
 *
 * Left side: real agent-core interactive TUI instances running in ptys (node-pty).
 * Right side: Monaco IDE + explorer, live-synced by the file watcher.
 * The agent-core host streams agent events (tool calls, busy
 * state) to sidecar files we tail — that powers auto-open of files
 * mid-run and the modified-files panel.
 */
// First import: installs on evaluation, before any other module can stat into asar.
import "./asar-stats-deprecation.ts";
import { renameBoundEntry } from "./worldline-git.js";
import { app, BrowserWindow, clipboard, dialog, ipcMain as electronIpcMain, Menu, nativeTheme, net, Notification, protocol, session, shell, WebContentsView, type MessageBoxOptions, type Session } from "electron";

// Name the app for the macOS menu bar and user-data paths. Unpackaged runs default to "Electron".
app.setName("Termina");
protocol.registerSchemesAsPrivileged([
  {
    scheme: "termina-media",
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  },
]);
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, watch, type FSWatcher } from "node:fs";
import { access, cp, lstat, mkdir, open, readFile, readdir, realpath as fsRealpath, rename as fsRename, rm, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { revertReviewedFile } from "./review-revert.js";
import { readPromotionEntry } from "./worldlines/promotion-recovery/entry-state.js";
import { ensureBoundRelativeDirectory } from "./worldlines/promotion-recovery/bound-dirs.js";
import { awaitAbortable } from "./worldlines/promotion-recovery/primitives.js";
import { SessionForkClient } from "./session-fork.js";
import { SessionRetentionOwner } from "./session-retention.js";
import {
  isPtyDocumentCurrent,
  isPtyFrameEventCurrent,
  isPtyLifecycleCurrent,
  isPtyRendererSendTargetCurrent,
  isPtyReadyHandshakeCurrent,
  sendPtyRendererMessage,
  type PtyDocumentIdentity,
  type PtyLifecycleIdentity,
  type PtyRendererSendTarget,
} from "./pty-egress.js";
import { AgentStartEvent, SidecarEvent, SidecarEventDelivery, SidecarTailer } from "./sidecar.js";
import { IGNORED_SEGMENTS, ProjectWatcher, watchContentIdentity } from "./watcher.js";
import { SnapshotStore, bindOwnedDirectory, bindOwnedEntry, boundPromotionEnsureDirectory, boundPromotionListEntries, boundPromotionOpenDirectory, boundPromotionReadFile, captureRootInRepo, createOwnedDirectory, disposeWorldlineGitCore, gitBranch, gitCommonDir, gitHead, gitObjectFormat, gitRemotes, gitRepoLog, gitTrackedFiles, removeBoundOwnedDirectory, removeBoundOwnedEntry, trustResourceHashes, type BoundPromotionExpectedLeaf, type PromotionFsIdentity, type SourceState, writeBoundOwnedFile } from "./worldline-git.js";
import { EvidenceHomeStore } from "./evidence-home.js";
import { benchmarkConfigFrom, detectTestCommand, detectTestFromState } from "./verify-detect.js";
import { WorldlineManager, WorldlinesUnavailableError, recoverPromotionJournals, type RunRecord } from "./worldlines/index.js";
import { classifyOpenedGitRoot, worldlineAppReadPaths, worldlineCaptureHead, worldlineCapturePrimary, worldlinePreflight } from "./worldlines/bootstrap.js";
import {
  candidateSandboxLaunch,
  evidenceProfileContent,
  filterCandidateEnvironment,
  filterVerifyEnvironment,
  terminateSandboxProcessGroup,
} from "./sandbox.js";
import { parseFailingTests, verifyFailSummary } from "./evidence.js";
import { changedLinesInAfter } from "../shared/line-diff.js";
import { readPromptPayloadFile } from "./prompt-payload.js";
import { createAppUpdater, updateMenuCopy, type AppUpdateController } from "./app-update.js";
import { installCliCommand, uninstallCliCommand, isCliCommandInstalled, parseTargetCwdFromArgv } from "./cli-install.js";
import {
  MAX_DISPATCH_WORKERS,
  dispatchWorkerModel,
  findTaskByText,
  finalizePlanTasks,
  formatDispatchBriefing,
  isReviewTask,
  markPlanProgress,
  mergePlanWithExternalTasks,
  parsePlanModelMarker,
  parsePlanTasks,
  parseScheduleMarker,
  pickDispatchTasks,
  reattachDispatchAssignments,
  settleDispatchTask,
} from "./plan-board.js";
import { AppPreferencesStore } from "./preferences.js";
import { filterAgentEnvironment } from "./agent-env.js";
import { hookActivitySignals, observeHookWire } from "./external-cli/activity.js";
import { externalCliResumeArgs, hookSessionId } from "./external-cli/session.js";
import { HookServer, hookSocketPath, type HookMessage } from "./external-cli/hook-server.js";
import { hookCommand, resolveHookNode, writeHookScript } from "./external-cli/hook-script.js";
import { externalCliLaunch, prepareExternalCli, prepareInstalledExternalClis } from "./external-cli/prepare.js";
import { SubagentHost } from "./subagents.js";
import { CliControlServer } from "./cli-server.js";
import {
  CompanionServer,
  type CompanionActionResult,
  type CompanionAttentionPayload,
  type CompanionTerminalBrief,
  type CompanionTerminalSummary,
  type CompanionTimelineStep,
} from "./companion-server.js";
import { anchorClaimPath, isSubagentManagedFile } from "../agent-core/subagents.js";
import { MAX_SESSION_SEARCH_QUERY } from "./session-search.js";
import { DiagnosticsRunner } from "./diagnostics.js";
import { ScheduleRunner, type ScheduleTickTask } from "./schedule.js";
import { ProjectPathIndex, SearchGenerations, listProjectSnapshot, searchProjectFiles } from "./quick-open.js";
import { formatProjectSnapshot, MAX_PROJECT_SNAPSHOT_BYTES } from "./main/project-snapshot.js";
import { chooseProjectTerminal, storedProjectOrder } from "./main/project-entry.js";
import { projectWorkSummary, workOverview } from "./main/work-summary.js";
import { planOwnerError, samePlanTaskSnapshot } from "./plan-board.js";
import { formatVerifyContext, invalidateVerify, isVerifySourceCurrent, verifyOutputTail } from "./main/verify-source.js";
import { closeConfirmation, closeTaskText, type CandidateCloseImpact, type TerminalCloseImpact } from "./main/close-confirm.js";
import { SourceAdmissions, sourceTreesOverlap, type SourceClaim } from "./main/source-admission.js";
import { searchProjectContent } from "./content-search.js";
import { ackPath, appendPendingImages, MAX_PENDING_IMAGES, pendingImageState } from "../agent-core/host.js";
import {
  coreSessionFile as bundleSessionFile,
  isCoreSessionId,
  MAX_RETAINED_EMPTY_SESSION_BUNDLES,
  parseSessionBundlePath,
  sessionBundleHasContent,
} from "../agent-core/session.js";
import {
  formatAgentDropText,
  isAuthorizedDropSender,
  normalizeDroppedPaths,
  partitionDroppedPaths,
  quotePosixPaths,
  readDroppedImages,
  splitImageDropBudget,
  validatePathDropTargets,
} from "./terminal-drop.js";
import { MAX_ROSTER_PLAN_TASKS, type TerminalRosterEntry } from "./terminal-roster.js";
import { rosterFilePath, type RosterTerminal } from "./roster-store.js";
import { ProjectKeyRegistry } from "./project-keys.js";
import { processCwd } from "./process-cwd.js";
import { terminalWebUrl } from "../shared/terminal-link.js";
import { AgentTerminalInstance } from "./terminal-instance.js";
import { WebPreviewManager, type WebPreviewSession, type WebPreviewTerminalTarget, type WebPreviewView, type WebPreviewWindow } from "./web-preview.js";
import { TerminalRuntime, dispatchViewerId, worldlineViewerId } from "./terminal-runtime.js";
import {
  activityFor,
  activityKey,
  activityToolTarget,
  activityView,
  applyActivityEvent,
  emptyActivityInput,
  hasLiveAgentWork,
  type ActivitySignal,
  type AgentActivityInput,
} from "./agent-activity.js";
import { AttentionNotifier, type AttentionReason, type AttentionSource, type AttentionTarget } from "./attention-notifier.js";
import { PathLookup } from "./path-lookup.js";
import { GithubIntakeService, createDefaultGhTokenResolver, formatGithubTerminalContext } from "./github-intake.js";
import { attachAppWindowSecurity, appWindowOptions } from "./window-chrome.js";
import { nativeImageLooksUnpainted, nativeImageSolidHex, cssHexEquals } from "./paint-watchdog.js";
import {
  isChallengeProfile,
  isFlushResult,
  isUnsavedConfirmResult,
  isWorldlineLabel,
  parsePtyAckPayload,
  parseRendererCapability,
  parseTerminalCreateOptions,
  parseTerminalTarget,
} from "./main/ipc-validate.js";
import {
  newWorkspaceState,
  nextProjectId,
  pathInside,
  primaryWorkspaceOf,
  sameUserPath,
} from "./main/project-workspace.js";
import { isPdfPreviewUrl, previewContentType, previewKind } from "../shared/preview-media.js";
import { normalizePreviewUrl } from "../shared/web-preview.js";
import { decodeEditorText, readEditorFile } from "./main/editor-file.js";
import { acceptReviewHunkOnInstance, reviewBaseline, revertReviewHunkOnInstance } from "./main/change-review.js";
import { suggestCommitMessage, type CommitDiffFile } from "./commit-message.js";
import { isReviewHunkSpec } from "../shared/review-hunk.js";
import { EditorDraftStore } from "./editor-drafts.js";
import { EditorDraftSession } from "./main/editor-draft-session.js";
import { MAX_OPEN_PROJECTS, normalizeAppPreferences, normalizeUserPreferencePatch, recordRecentFile, recordRecentModel, sanitizeShortcutMap } from "../shared/preferences.js";
import { HIDE_THINKING_CSI, SHOW_THINKING_CSI, quoteShellArg, thinkingStartupArgs } from "../shared/terminal-control.js";
import { evictOldest } from "../shared/evict-oldest.js";
import { orderByStrip, reorderPermutation } from "../shared/tab-order.js";
import { validateGrepPattern } from "../shared/grep-pattern.js";
import { syncParentDir } from "../shared/fsync.js";
import { durableAtomicWrite, reapWriteTemps } from "../shared/durable-write.js";
import { isErrno, isRecord } from "../shared/guards.js";
import {
  matchLongestProjectRoot,
  parseOpenTarget,
  verifyStateToExitCode,
  type CliCommandRequest,
  type CliResponseEnvelope,
} from "../shared/cli-protocol.js";
import {
  DEFAULT_SHORTCUTS,
  defaultAppPreferences,
  isTuiOwnedShortcut,
  type AppPreferences,
  type CommandId,
  type CompanionPairingInfo,
  type CompanionStatus,
  type ContentHit,
  type ExplorerEntry,
  type EditorFileResult,
  type ExternalCli,
  type UnsavedConfirmResult,
  type InstanceSummary,
  type TerminalCloseResult,
  type PlanTask,
  type RecorderState,
  type SessionHit,
  type ShortcutCommand,
  type ShortcutMap,
  type TerminalPasteResult,
  type TimelineEvent,
  type TimelinePrefix,
  type TimelineProgress,
  type ProjectWorkspaceRef,
  type FolderOpenedPayload,
  type ProjectActivateResult,
  type WorkAttentionInspectResult,
  type WorkAttentionReason,
  type WorkOverview,
  type RendererIpcCapability,
  type SuggestCommitResult,
  type VerifyInfo,
  type VerifyResultState,
  type VerifySource,
  type WebPreviewBounds,
} from "../shared/types.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const MAX_OPEN_FILE_SIZE = 2 * 1024 * 1024;
/** Images and PDFs are streamed, not loaded into the text editor. */
const MAX_PREVIEW_FILE_SIZE = 32 * 1024 * 1024;
const MAX_PROMPT_BYTES = 20 * 1024 * 1024;
/** Bound for ~/.termina/agent/auth.json when checking whether a provider exists. */
const MAX_AUTH_JSON_BYTES = 128 * 1024;

const MAX_CLIPBOARD_BYTES = 4 * 1024 * 1024;
/** Absurd terminal dimensions are clamped before they reach the pty ioctl. */
const MAX_TERMINAL_DIMENSION = 1024;
const MAX_EXPLORER_ENTRIES = 2000;
const MAX_VERIFY_OUTPUT = 200_000;
/** Debounce for snapshot refresh after watcher bursts. */
const PROJECT_SNAPSHOT_DEBOUNCE_MS = 5000;
/** Timeline snapshots bigger than this are dropped (dot stays, no content). */
const MAX_SNAPSHOT_SIZE = 100_000;
/** Bound for one timeline:content wait on a write-snapshot ready signal. */
const TIMELINE_CONTENT_WAIT_MS = 2500;
/** file:changed pushes the content only up to this byte budget. The
 *  renderer fetches larger files on demand. */
const MAX_LIVE_SYNC_BYTES = 256 * 1024;
/** Cap the per-terminal timeline so memory stays bounded. */
const MAX_TIMELINE_EVENTS = 400;
/** Total snapshot bytes kept per terminal — oldest content is dropped first. */
const MAX_TIMELINE_CONTENT_BYTES = 4 * 1024 * 1024;
/** A watcher change within this window after a tool event is the same action. */
const TOOL_CHANGE_DEDUP_MS = 1500;
/** Unowned disk writes (installs, builds, tests) inside this window refresh
 *  the last change dot instead of adding one per file. */
const CHANGE_BURST_MS = 2000;
/** Bound one checkpoint's watcher-idle barrier without blocking main. */
const CHECKPOINT_IDLE_WAIT_MS = 1000;
/** Overall deadline for one checkpoint capture: a wedged core must stall
 *  one terminal's sidecar queue for seconds, not forever. */
const CHECKPOINT_CAPTURE_TIMEOUT_MS = 30_000;

/** One source tree the app controls (WORLDLINES §6.2). */
interface WorkspaceState {
  id: string;
  root: string;
  /** Canonical physical source scope, distinct from the displayed root alias. */
  canonicalRoot: string;
  /** True for the opened project; false for worldline candidates. */
  primary: boolean;
  /** The comparison that owns a candidate workspace. */
  comparisonId?: string;
  /** Bumped on every watcher-observed content change. */
  generation: number;
  /** The id of the current write-lease holder, or null. */
  writerId: string | null;
  /** Re-entrancy depth for nested write lease acquisition. */
  leaseDepth?: number;
  watcher: ProjectWatcher | null;
  terminalIds: Set<string>;
  /** The last captured state commit (the lineage parent). */
  lastStateCommit: string | null;
  /** Serializes incremental moment captures so siblings never snapshot the same parent. */
  momentCapturePromise: Promise<void> | null;
  /** Consecutive moment captures that raced the watcher (bounds the retry). */
  momentUnsettledRetries: number;
  /** Last wall-clock reseed after a capture failure (bounds retries). */
  lastReseedMs: number;
  /** New retained blob bytes since the index (WORLDLINES §9). */
  retainedBlobBytes: number;
  /** Resolves when the initial index capture finished. */
  indexReady: Promise<void> | null;
  /** True once the initial index capture settled (success or failure). */
  indexDone: boolean;
  /** Why recording is unavailable, when it is. */
  recordError: string | null;
  /** Last watcher transition per path as 1-based changed lines. The editor
   *  paints these on open, so highlights do not depend on tab history. */
  changeLines: Map<string, number[]>;
}

/** A start preflight waiting for agent_start to consume its token. */
interface PendingPreflight {
  requestId: string;
  token: string;
  terminalId: string;
  workspaceId: string;
  startState: SourceState | null;
  generation: number;
  leaseRequester: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  /** The trust-sensitive resource hashes at preflight time (§6.7). */
  trustHashes: Record<string, string> | null;
}

/** One FIFO waiter for a workspace write lease. */
interface LeaseWaiter {
  requesterId: string;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: { ok: boolean; generation: number; error?: string }) => void;
}

/** Packaged node/bin first on PATH so agent and project commands resolve it. */
function prependBundledNodePath(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const bundledNode = join(process.resourcesPath, "node", "bin");
  if (existsSync(bundledNode)) {
    env.PATH = `${bundledNode}${env.PATH ? `:${env.PATH}` : ""}`;
  }
  return env;
}

/** The environment for an agent process: the host env minus injection and session pins. */
function cleanEnv(): Record<string, string | undefined> {
  return prependBundledNodePath(filterAgentEnvironment(process.env));
}

/**
 * Bundled agent-core entry. ELECTRON_RUN_AS_NODE cannot read inside the
 * asar; spawn the unpacked copy.
 */
function coreEngineBinary(): string {
  return join(__dirname, "agent-core.mjs").replace("app.asar", "app.asar.unpacked");
}

/**
 * Candidate processes get a minted environment capability, never the ordinary
 * terminal environment. The selected provider is the only ambient credential
 * namespace that may cross the boundary; copied auth files remain preferred.
 */
function candidateEnv(provider: string | null): Record<string, string | undefined> {
  return prependBundledNodePath(filterCandidateEnvironment(process.env, provider, []));
}

/**
 * Project-controlled commands (Primary Verify test scripts, background
 * diagnostics) get a minted environment, never the ambient terminal
 * environment: a repo's test script must not inherit provider tokens,
 * SSH/proxy variables, or the app's own sidecar config. Same allowlist
 * idea as the candidate Verify env.
 */
function verifyEnv(): Record<string, string | undefined> {
  return prependBundledNodePath(filterVerifyEnvironment(process.env, []));
}

/** Thinking levels the agent accepts. Reject anything else at spawn. */
const AGENT_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const AGENT_PERMISSION_MODES = new Set(["always", "dangerous", "ask"]);
type AgentPermissionMode = "always" | "dangerous" | "ask";
const MAX_AGENT_MODEL_CHARS = 256;
const MAX_AGENT_USAGE_CHARS = 512;

/**
 * True for the e2e suite, which drives this same app in a real window. A shown
 * window takes the user's focus for the whole run, so the suite asks for a
 * window that is never displayed (tests/e2e/fixtures.ts sets TERMINA_E2E_HIDDEN).
 * `backgroundThrottling` stays off because Chromium throttles timers in hidden
 * windows, which would change the timing the tests assert against. Absent the
 * variable, launch behavior is exactly as before.
 */
const E2E_HIDDEN_WINDOW = process.env.TERMINA_E2E_HIDDEN === "1";

/** Notification reason to the work item it usually belongs to (for click resolution). */
const ATTENTION_WORK_REASON: Partial<Record<AttentionReason, WorkAttentionReason>> = {
  "blocked:permission-required": "blocked",
  "blocked:stalled": "blocked",
  "blocked:tool-error-loop": "blocked",
  "blocked:lease-wait": "blocked",
  "blocked:exited-mid-run": "blocked",
  "verify:fail": "verify-failed",
  "verify:timeout": "verify-timeout",
  "task:completed": "pending-review",
  "task:failed": "task-failed",
};

/** One background process that runs a test command. */
interface VerifyJob {
  child: ReturnType<typeof spawn>;
  interrupted: boolean;
  /** One idempotent process-group cleanup operation for this worker. */
  cleanup: (signal: NodeJS.Signals, graceMs?: number) => Promise<boolean>;
}

/** A file the user changed while no agent terminal was busy. */
interface UserEdit {
  path: string;
  relPath: string;
  status: "created" | "modified";
  /** The content before the first user change. */
  prev?: string;
  /** The latest content. */
  content: string;
  at: number;
}

function capUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  return bytes.length <= maxBytes ? text : bytes.subarray(0, maxBytes).toString("utf8");
}

let shellsPromise: Promise<{ name: string; path: string }[]> | null = null;

function detectShells(): Promise<{ name: string; path: string }[]> {
  if (shellsPromise) return shellsPromise;
  const candidates: Array<[string, string]> = [
    ["zsh", "/bin/zsh"],
    ["bash", "/bin/bash"],
    ["sh", "/bin/sh"],
    ["fish", "/opt/homebrew/bin/fish"],
    ["fish", "/usr/local/bin/fish"],
    ["fish", "/usr/bin/fish"],
  ];
  shellsPromise = Promise.all(
    candidates.map(async ([name, path]) => {
      try {
        await access(path);
        return { name, path };
      } catch {
        return null;
      }
    }),
  ).then((found) => {
    const out: { name: string; path: string }[] = [];
    for (const item of found) {
      if (item && !out.some((s) => s.name === item.name)) out.push(item);
    }
    return out;
  });
  return shellsPromise;
}

/**
 * All per-project state. One entry per opened folder.
 */
interface ProjectState {
  id: string;
  /** Last admitted terminal in this application session; generation prevents recycled IDs. */
  lastTerminal?: { id: string; generation: number };
  /** The opened folder. */
  cwd: string;
  /** The canonical project root (the Git top level). */
  canonicalRoot: string;
  /** Identity captured at the explicit project-open admission boundary. */
  primaryRootIdentity: PromotionFsIdentity;
  /** One workspace per source tree: the primary plus candidates. */
  workspaces: Map<string, WorkspaceState>;
  /** The app-owned snapshot store of this project, or null. */
  storePromise: Promise<SnapshotStore | null> | null;
  /** The store directory (app-owned, outside the project). */
  storeDir: string | null;
  /** Files the user marked as theirs (canonical paths). The agent is told
   *  not to modify them without asking. */
  mineFiles: Set<string>;
  /** Serializes Mine mutations and their two persisted views. */
  mineCommit: Promise<void>;
  /** The worldline manager (Fork Run candidates). */
  worldlines: WorldlineManager | null;
  /** Terminal ids owned by this project (agents, shells, candidates). */
  terminalIds: Set<string>;
  /** Activation epoch of the last folder push for this project, or zero. */
  activationGeneration: number;
  /** Roster entries that failed to spawn this session. Keep them on disk so a later launch can retry. */
  unrestoredTerminals: TerminalRosterEntry[];
  /** Roster, session-dir and mine-file name (ProjectKeyRegistry). */
  sessionKey: string;
}

/** Env vars the agent treats as a provider credential (see agent-core providers). */
const AGENT_PROVIDER_ENV = [
  "ANTHROPIC_API_KEY",
  "ANT_LING_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "NVIDIA_API_KEY",
  "GEMINI_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "CEREBRAS_API_KEY",
  "CLOUDFLARE_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "AI_GATEWAY_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
  "OPENCODE_API_KEY",
  "RADIUS_API_KEY",
  "HF_TOKEN",
  "FIREWORKS_API_KEY",
  "TOGETHER_API_KEY",
  "BASETEN_API_KEY",
  "KIMI_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "QWEN_TOKEN_PLAN_API_KEY",
  "QWEN_TOKEN_PLAN_CN_API_KEY",
  "XIAOMI_API_KEY",
  "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
] as const;

/** True when process env already supplies an agent provider key. */
function envHasAgentProvider(env: NodeJS.Dict<string | undefined>): boolean {
  for (const key of AGENT_PROVIDER_ENV) {
    if (env[key]) return true;
  }
  return false;
}

/** True when core auth.json holds at least one provider credential
 *  (api_key with a key, or oauth with a refresh token). */
function authJsonHasCoreCredential(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  for (const value of Object.values(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    const type = typeof entry.type === "string" ? entry.type : "";
    if (type === "oauth" && typeof entry.refresh === "string" && entry.refresh.length > 0) return true;
    if (type === "api_key" && typeof entry.key === "string" && entry.key.length > 0) return true;
  }
  return false;
}

let quitConfirmed = false;
let cleanupComplete = false;
let cleanupStarted = false;
let rendererWindowGenerationSeq = 0;
let rendererGenerationSeq = 0;
let rendererLoadGenerationSeq = 0;

class TerminaApp {
  private win: BrowserWindow | null = null;
  /** Live localhost previews for this window, created lazily on first open. */
  private webPreview: WebPreviewManager | null = null;
  /** Authenticated local control server for `termina` CLI subcommands, or null. */
  private cliServer: CliControlServer | null = null;
  /** Opt-in loopback/Tailscale Remote Companion HTTP + SSE server, or null. */
  private companionServer: CompanionServer | null = null;
  private companionStartError: string | null = null;
  private rosterSaveNotice: Promise<void> | null = null;

  private noteRosterSaveFailure(message: string): void {
    if (this.rosterSaveNotice || this.disposed) return;
    const payload: MessageBoxOptions = {
      type: "warning",
      message: "The terminal list could not be saved",
      detail: `${message}\n\nOpen terminals stay in this session. A restart restores the last saved list.`,
    };
    const win = this.win;
    this.rosterSaveNotice = (win ? dialog.showMessageBox(win, payload) : dialog.showMessageBox(payload))
      .then(() => undefined, () => undefined)
      .finally(() => {
        this.rosterSaveNotice = null;
      });
  }

  private runtime = new TerminalRuntime({
    sendChunk: (terminalId, terminalGeneration, windowGeneration, rendererGeneration, sequence, data) =>
      this.sendPtyEvent("pty:data", windowGeneration, rendererGeneration, {
        id: terminalId,
        generation: terminalGeneration,
        windowGeneration,
        rendererGeneration,
        sequence,
        data,
      }),
    sendExit: (terminalId, terminalGeneration, windowGeneration, rendererGeneration, sequence, code) =>
      this.sendPtyEvent("pty:exit", windowGeneration, rendererGeneration, {
        id: terminalId,
        generation: terminalGeneration,
        windowGeneration,
        rendererGeneration,
        sequence,
        code,
      }),
    isDisposed: () => this.disposed,
    shouldAdmitSidecar: (terminalId) => this.shouldAdmitTerminalSidecar(terminalId),
    onSidecarEvent: (terminalId, event) => this.handleSidecarEvent(terminalId, event),
    onSidecarError: (error, failedEvent) => console.warn(`[main] sidecar ${failedEvent.t} failed: ${error.message}`),
    onPtyExitBeforeRelease: (inst, rendererTarget, details) => this.handlePtyExitBeforeRelease(inst, rendererTarget, details),
    onPtyExitAfterRelease: (inst, rendererTarget, details) => this.handlePtyExitAfterRelease(inst, rendererTarget, details),
    onPtyKeyboardMode: (id, generation) => {
      this.sendPtyModes(id, generation, this.rendererWindowGeneration, this.rendererGeneration);
    },
  }, {
    eventsDir: process.env.TERMINA_EVENTS_DIR ?? join(app.getPath("temp"), "termina-sidecars"),
    rosterHost: {
      usableModel: (model) => this.usableAgentModel(model),
      rosterSaveFailed: (message) => this.noteRosterSaveFailure(message),
    },
  });
  /** Exit owner snapshot taken while the instance is still mapped. */
  private readonly ptyExitOwners = new WeakMap<AgentTerminalInstance, { exitOwner: ProjectState | null; persistOwner: ProjectState | null }>();
  /** In-flight initial project/terminal restoration on app boot. */
  private initialRestorePromise: Promise<void> | null = null;
  /** True only while the current renderer can consume pushed IPC. */
  private rendererReady = false;
  /** BrowserWindow identity and current renderer-document generations. */
  private rendererWindowGeneration = 0;
  private rendererGeneration = 0;
  /** Main-issued capability for the current renderer document. */
  private rendererDocumentNonce = "";
  /** Exact main-frame load/process identity for same-WebContents callbacks. */
  private rendererLoadGeneration = 0;
  private rendererProcessId = 0;
  private rendererFrameRoutingId = 0;
  private rendererLoadPending = false;
  /** Snapshot that state-changing load callbacks must match before acting. */
  private rendererPendingLoad: PtyLifecycleIdentity | null = null;
  /** A crash/reload has invalidated the old document; the next main-frame
   * navigation supplies the replacement process/routing pair. */
  private rendererAwaitingNewFrame = false;
  /** Exact frame pair invalidated by the most recent renderer crash. */
  private rendererCrashedFrame: { processId: number; frameRoutingId: number } | null = null;
  /** Only this app document may receive a privileged renderer capability. */
  private trustedRendererProtocol: "file:" | "http:" | "https:" | null = null;
  private trustedRendererOrigin: string | null = null;
  private trustedRendererFilePath: string | null = null;
  /** The renderer-facing project (the tab in front), or null. */
  private project(): ProjectState | null {
    return this.activeProjectId ? this.projects.get(this.activeProjectId) ?? null : null;
  }

  /** The project that owns a terminal, or null. */
  private projectOfTerminal(terminalId: string): ProjectState | null {
    const inst = this.runtime.get(terminalId);
    if (!inst?.projectId) return null;
    return this.projects.get(inst.projectId) ?? null;
  }

  /** The project that holds a recorded run, or null. */
  private projectForRun(runId: string): ProjectState | null {
    for (const project of this.projects.values()) {
      if (project.worldlines?.runOf(runId)) return project;
    }
    return null;
  }

  /** The project that owns a workspace, or null. */
  private projectOfWorkspace(workspaceId: string): ProjectState | null {
    const projectId = this.workspaceOwners.get(workspaceId);
    return projectId ? this.projects.get(projectId) ?? null : null;
  }

  /** True while the given project id is opening or closing. */
  private projectIsSwitching(projectId: string | undefined): boolean {
    return projectId !== undefined
      && (this.switchingProjects.has(projectId) || this.projectClosePromises.has(projectId));
  }

  private shouldAdmitTerminalSidecar(terminalId: string): boolean {
    if (this.disposed) return false;
    // A synchronous spawn can emit before adoption; leave unknown ids on disk.
    if (!this.runtime.has(terminalId) && !this.subagents.hasStream(terminalId)) return false;
    const project = this.projectOfTerminal(terminalId);
    if (!this.projectIsSwitching(project?.id)) return true;
    // Opening awaits these registered startup handshakes. Closing still
    // holds every event at its durable cursor until teardown finishes.
    return !!project && !this.projectClosePromises.has(project.id)
      && !!project.worldlines?.candidateContextOf(terminalId);
  }

  /** A workspace by id, across all projects. Ids are globally unique. */
  private workspaceById(workspaceId: string): WorkspaceState | null {
    return this.projectOfWorkspace(workspaceId)?.workspaces.get(workspaceId) ?? null;
  }
  /** One workspace per source tree (WORLDLINES §6.2). */
  /** One open project: its workspaces, store, and worldline manager. */
  private projects = new Map<string, ProjectState>();
  private activeProjectId: string | null = null;
  /** workspace id → project id. Watcher and IPC lookups stay O(1). */
  private workspaceOwners = new Map<string, string>();
  /** Last auth.json check. A matching mtime and size skip the parse. */
  private loginHint: { mtimeMs: number; size: number; needsLogin: boolean } | null = null;
  private loginHintWatcher: FSWatcher | null = null;
  private loginHintTimer: ReturnType<typeof setTimeout> | null = null;
  private get eventsDir(): string { return this.runtime.eventsDir; }
  private get tailer(): SidecarTailer {
    const tailer = this.runtime.tailer;
    if (!tailer) throw new Error("terminal runtime has no events dir");
    return tailer;
  }
  /** The app-private session branch workspace. */
  private sessionWorkspaceDir = join(this.eventsDir, "session-workspace");
  /** Identity of the events root bound during this launch. */
  private eventsDirBinding: PromotionFsIdentity | null = null;
  /** True only when the persisted root provenance matched this launch. */
  private eventsDirProvenanceTrusted = false;
  /** Headless background subagent runs (SUBAGENTS-PLAN.md Phase 2). */
  private subagents = new SubagentHost({
    eventsDirFor: (terminalId) => {
      const inst = this.runtime.get(terminalId);
      return inst && !inst.closed && !inst.pty.hasExited && !this.disposed ? this.eventsDirOf(inst) : null;
    },
    baseEnv: () => cleanEnv(),
    coreBinary: () => coreEngineBinary(),
    sessionRootFor: async (cwd) => {
      const dir = await this.coreProjectSessionDir(cwd);
      await this.reclaimUnusedEmptyCoreSessions(dir);
      return dir;
    },
    admitSession: (sessionFile, signal) => this.sessionFork.admitCoreSession(sessionFile, { signal }),
    appendMailboxNote: (terminalId, note) => this.appendMailboxNote(terminalId, note),
    ownerRunsChanged: (terminalId) => this.sourceAdmissions.releaseRetained(terminalId),
    watchStream: (terminalId) => this.runtime.watchSidecar(terminalId),
    releaseStream: (terminalId) => {
      this.runtime.finishMutation(terminalId);
      this.runtime.stopSidecar(terminalId);
      this.runtime.deleteSidecarQueue(terminalId);
    },
    attachSession: (terminalId, viewerId) => {
      this.runtime.subscribe(terminalId, viewerId);
    },
    detachSession: (terminalId, viewerId) => {
      this.runtime.unsubscribe(terminalId, viewerId);
    },
    dispatchKeysFor: async (ownerId) => {
      const owner = this.runtime.get(ownerId);
      if (!owner) return { keys: new Set<string>(), root: "" };
      const ws = this.workspaceOfTerminal(owner);
      const root = ws?.root ?? owner.cwd;
      return { keys: await this.dispatchPathKeysInFlight(ownerId, root), root };
    },
    canonicalPath: (p) => this.canonicalPath(p),
    isWorldlineTerminal: (terminalId) =>
      this.runtime.hasCandidateSidecar(terminalId) || this.isWorldlineTerminal(terminalId),
    workspaceRootFor: (terminalId) => {
      const inst = this.runtime.get(terminalId);
      if (!inst) return null;
      const ws = this.workspaceOfTerminal(inst);
      return { root: ws?.root ?? inst.cwd, cwd: inst.cwd };
    },
    // Primary terminals start in `ask`. Child `always` requires the parent's
    // live policy (sidecar agent_start / agent_settings), not a forged task
    // file. Host-env TERMINA_CORE_APPROVE=all remains an explicit launch
    // opt-in. Worldline candidates never qualify: the host refuses their spawns.
    autoApproveAllowedFor: (terminalId) => {
      if (this.runtime.hasCandidateSidecar(terminalId) || this.isWorldlineTerminal(terminalId)) return false;
      const inst = this.runtime.get(terminalId);
      if (inst?.permissionMode === "always") return true;
      return cleanEnv().TERMINA_CORE_APPROVE === "all";
    },
  });
  private paintWatchdog: ReturnType<typeof setInterval> | null = null;
  private menuCache: [Electron.Menu | null, Electron.Menu | null] = [null, null];
  private restoringProjects = false;
  private appUpdater: AppUpdateController | null = null;
  private installingUpdate = false;
  /** In-flight background verify runs by owner terminal id. */
  private verifyRuns = new Map<string, AgentTerminalInstance>();
  /** Resolvers waiting for a terminal's next non-running Verify verdict. */
  private verifyWaiters = new Map<string, Set<(verify: VerifyInfo) => void>>();
  /** Background static diagnostics; main supplies live reads into app state. */
  private diagnostics = new DiagnosticsRunner({
    workspaceById: (workspaceId) => this.workspaceById(workspaceId),
    isProjectSwitching: (workspaceId) => {
      const owner = this.projectOfWorkspace(workspaceId);
      return !owner || this.projectIsSwitching(owner.id);
    },
    isDisposed: () => this.disposed,
    isTerminalCurrent: (inst) => this.runtime.get(inst.id) === inst && !inst.closed,
    eventsTarget: (terminalId) => {
      // finish() already gated on isTerminalCurrent, so this is the run's terminal.
      const inst = this.runtime.get(terminalId);
      if (!inst) return null;
      const binding = this.eventsBindingOf(inst);
      if (!binding) return null;
      return { dir: this.eventsDirOf(inst), binding };
    },
    verifyEnv: () => verifyEnv(),
  });
  /** Debounced snapshot refresh timers by workspace id. */
  private projectSnapshotTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Background test processes by owner terminal id. */
  private verifyJobs = new Map<string, VerifyJob>();
  /** Busy agent terminal ids: concurrent runs in one workspace overlap. */
  private busyAgents = new Set<string>();
  /** Source reservations span startup, a run, and its background children. */
  private sourceAdmissions = new SourceAdmissions(
    (id) => this.subagents.activeRunIds(id).length > 0,
    (claim) => this.expireSourceAdmission(claim),
  );
  /** Dispatch workers: worker terminal id → its task text. */
  private terminalCloseRequests = new WeakMap<AgentTerminalInstance, Promise<TerminalCloseResult>>();
  private dispatchWorkers = new Map<string, string>();
  /** Dispatch runs: worker terminal id → owner + the dispatched task text. */
  private dispatchRuns = new Map<string, { ownerId: string; taskText: string }>();
  /** Covers pick, leases, private startup files and spawn for every dispatch caller. */
  private dispatchPreparations = new Set<string>();
  /** Dispatch mailbox notes per terminal, flushed to mailbox-<id>.md. */
  private dispatchMailbox = new Map<string, string[]>();
  /** Background schedule tick; main supplies live reads into app state. */
  private schedules = new ScheduleRunner({
    isDisposed: () => this.disposed,
    agentTasks: () => this.agentScheduleTasks(),
    dispatchRun: (ownerId, taskText) => this.dispatchRun(ownerId, taskText),
  });
  /** Owner terminal id → task text awaiting an automatic verify after a
   *  dispatch worker settled with its task done. Consumed once by the
   *  verify finish path; never retried. */
  private autoVerifyTasks = new Map<string, string>();
  /** Owner terminal id → consecutive failed verifies (manual or auto).
   *  Seeded by any failure, consumed by the loop below. Pass, cancel, or
   *  terminal close clears it. */
  private autoVerifyFailures = new Map<string, number>();
  private verifyContextWrites = new Map<string, Promise<void>>();
  /** Consecutive failed verifies before the automatic loop stops. */
  private static readonly MAX_AUTO_VERIFY_ATTEMPTS = 3;
  /** True after the native owner has bound the events directory. */
  private eventsDirReady = false;

  /** Files the user changed while no agent terminal was busy. The agent
   *  receives them on its next turn. It adapts instead of overwriting them.
   *  One map per workspace. */
  private userEditsByWorkspace = new Map<string, Map<string, UserEdit>>();

  /** The session-fork client. Bundle forks run in the worker. */
  private sessionFork = new SessionForkClient();

  /** The app-owned worlds root. */
  private userDataDir = process.env.TERMINA_USER_DATA_DIR ?? app.getPath("userData");
  private externalHooks: { server: HookServer; socketPath: string } | null = null;
  /** Durable provenance for the launch-persistent events root. */
  private eventsDirAnchorPath = join(this.userDataDir, "termina-events-root.json");
  /** Durable root for core finalization artifacts, separate from launch scratch. */
  private retainedSessionRoot = join(this.userDataDir, "retained-sessions");
  private sessionRetention = new SessionRetentionOwner(this.retainedSessionRoot);
  private preferencesStore = new AppPreferencesStore(join(this.userDataDir, "preferences.json"));
  private projectKeys = new ProjectKeyRegistry(join(this.userDataDir, "project-keys.json"));
  private editorDrafts = new EditorDraftStore(join(this.userDataDir, "editor-drafts"));
  private editorDraftSession = new EditorDraftSession(this.editorDrafts);
  private preferences: AppPreferences = defaultAppPreferences();
  private preferenceCommits: Promise<void> = Promise.resolve();
  private shortcutMap: ShortcutMap = { ...DEFAULT_SHORTCUTS };
  /** Renderer-reported scope: a live core TUI owns keyboard focus, so the menu blanks the Ctrl+P / Ctrl+R accelerators it would otherwise steal. */
  private coreTerminalFocused = false;
  /** Native terminal actions use the exact pane selected by this renderer document. */
  private terminalSelection: { id: string; generation: number; target: PtyRendererSendTarget } | null = null;
  /** One canonical workspace activation, shared by pushes and selection replies. */
  private workspaceActivation: {
    projectId: string; workspaceId: string; activationGeneration: number; selectionAction: number;
    target: PtyRendererSendTarget | null; current: (selection?: { id: string; generation: number }) => boolean; promise: Promise<FolderOpenedPayload | null>;
  } | null = null;
  private worldsRoot = process.env.TERMINA_WORLDS_DIR ?? join(this.userDataDir, "worlds");
  /** Input buffer for /clear (/new alias) slash-command detection (terminals:write is per keystroke). */
  private newCommandBuffers = new Map<string, string>();
  /** Live fold for `electron/agent-activity.ts`. Never persisted. */
  private activityInputs = new Map<string, AgentActivityInput>();
  private lastActivityKey = new Map<string, string>();
  /** Native attention popups kept alive until clicked or closed. */
  private attentionPopups = new Set<Notification>();
  /** Native OS attention notifications. One owner: `electron/attention-notifier.ts`. */
  private attentionNotifier = new AttentionNotifier({
    show: (notification) => {
      const popup = new Notification({ title: notification.title, body: notification.body });
      this.attentionPopups.add(popup);
      const release = (): void => {
        this.attentionPopups.delete(popup);
      };
      popup.on("click", () => {
        release();
        notification.onClick();
      });
      popup.on("close", release);
      popup.show();
    },
    openTarget: (target) => {
      this.focusWindow();
      void this.openAttentionTarget(target).catch((err) => {
        console.warn(`[main] attention target could not be opened: ${(err as Error).message}`);
      });
    },
    preferences: () => this.preferences,
    focused: () => this.win !== null && !this.win.isDestroyed() && this.win.isFocused(),
    supported: () => Notification.isSupported(),
    hidden: () => E2E_HIDDEN_WINDOW || process.env.NODE_ENV === "test",
  });
  /** One-use start preflights by token. */
  private pendingPreflights = new Map<string, PendingPreflight>();
  /** Write-snapshot fills keyed by the timeline event object (same reference pushTimeline mutates). */
  private timelineContentFills = new WeakMap<object, { promise: Promise<void>; resolve: () => void; timer: ReturnType<typeof setTimeout> }>();
  /** Capture tasks that must finish before store teardown. */
  private recordingTasks = new Set<Promise<unknown>>();
  /** Asynchronous bridge acknowledgements accepted from sidecar events. */
  private ackWrites = new Set<Promise<void>>();
  /** Renderer flush requests awaiting their report. */
  private flushWaiters = new Map<string, { workspaceId: string; resolve: (r: { ok: boolean; failed: string[] }) => void; timer: ReturnType<typeof setTimeout> }>();
  /** FIFO write-lease waiters per workspace id; empty queues are deleted. */
  private leaseWaiters = new Map<string, LeaseWaiter[]>();
  /** Renderer unsaved-buffer confirms awaiting their report. */
  private unsavedWaiters = new Map<string, { resolve: (r: UnsavedConfirmResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private pendingDraftDiscards = new Map<string, string[]>();
  private unsavedSeq = 0;
  /** Per-caller file:search generations; older same-caller walks abort so fast
   *  typing never stacks full-tree walks. */
  private fileSearchSeq = new SearchGenerations(["quick-open", "filter"] as const, "quick-open");
  /** Per-caller content:search generations; older same-caller searches abort. */
  private contentSearchSeq = new SearchGenerations(["modal", "explorer"] as const, "modal");
  /** Cached project file list for Quick Open; patched by watcher events. */
  private readonly pathIndex = new ProjectPathIndex();
  private userEditsWriteTimer: ReturnType<typeof setTimeout> | null = null;
  /** Paths the promotion is applying right now (suppress user-edit records). */
  private promotionPaths: Set<string> | null = null;
  /** Evidence homes retain the same provenance across the measurement. */
  private evidenceHomes = new EvidenceHomeStore({
    eventsDir: () => this.eventsDir,
    eventsBinding: () => this.eventsDirBinding,
  });
  private static readonly USER_EDITS_MAX = 50;
  private static readonly MAX_MODIFIED_FILES = 2000;
  private static readonly MAX_BASELINE_FILES = 2000;
  private static readonly MAX_BASELINE_BYTES = 64 * 1024 * 1024;
  private static readonly MAX_RUN_SNAPSHOTS = 2000;
  private static readonly MAX_RUN_SNAPSHOT_BYTES = 64 * 1024 * 1024;
  private static readonly MAX_PENDING_HINTS = 2000;
  private static readonly MAX_MINE_FILES = 2000;
  /**
   * The last watcher change per path. A single physical write can produce
   * several fs events; the duplicates must not count as fresh user edits.
   */
  private lastWatchChange = new Map<string, { workspaceId: string; identity: string; at: number }>();
  private static readonly LAST_WATCH_MAX = 500;
  private disposed = false;
  /** The project ids with an open or close in progress. Events of these
   *  projects wait; every other project keeps running. */
  private switchingProjects = new Set<string>();
  /** One close confirmation/teardown transaction per project. */
  private projectClosePromises = new Map<string, Promise<{ ok: boolean; error?: string; cancelled?: boolean }>>();
  private folderOpenPromise: Promise<{ cwd: string } | { cancelled: true }> | null = null;
  /** Opens in flight, by canonical root. */
  private projectOpens = new Map<string, Promise<ProjectState | null>>();
  /** Saved project list read at boot, and the roots in it not open yet. An
   *  unmounted volume keeps its slot until it opens again. */
  private bootProjectRoots: readonly string[] = [];
  private absentProjectRoots = new Set<string>();
  /** Monotonic project-selection epoch carried by folder/close pushes. */
  private projectActivationGeneration = 0;
  /** Latest action that is allowed to claim the active-project slot. */
  private projectSelectionAction = 0;
  private projectSelectionActionSeq = 0;

  private beginProjectSelectionAction(): number {
    const action = ++this.projectSelectionActionSeq;
    this.projectSelectionAction = action;
    return action;
  }

  private nextProjectActivationGeneration(): number {
    return ++this.projectActivationGeneration;
  }

  /** Configure the one URL/protocol that is allowed to host the app bridge. */
  private configureTrustedRendererTarget(devUrl: string | undefined): void {
    this.trustedRendererProtocol = null;
    this.trustedRendererOrigin = null;
    this.trustedRendererFilePath = null;
    if (devUrl) {
      try {
        const url = new URL(devUrl);
        if (url.protocol !== "http:" && url.protocol !== "https:") return;
        this.trustedRendererProtocol = url.protocol;
        this.trustedRendererOrigin = url.origin;
      } catch {
        // A malformed dev URL will fail at loadURL; fail closed for IPC too.
      }
      return;
    }
    this.trustedRendererProtocol = "file:";
    this.trustedRendererFilePath = resolve(join(__dirname, "..", "dist-renderer", "index.html"));
  }

  /** True only for the exact application origin (or packaged index file). */
  private isTrustedRendererUrl(value: unknown): boolean {
    if (typeof value !== "string" || !this.trustedRendererProtocol) return false;
    try {
      const url = new URL(value);
      if (url.protocol !== this.trustedRendererProtocol) return false;
      if (url.protocol === "file:") {
        if (!this.trustedRendererFilePath || url.hostname !== "") return false;
        return resolve(fileURLToPath(url)) === this.trustedRendererFilePath;
      }
      return url.origin === this.trustedRendererOrigin;
    } catch {
      return false;
    }
  }

  /** Bind capability checks to both the exact main frame and its trusted URL. */
  private isTrustedRendererFrame(frame: Electron.WebFrameMain | null | undefined, mainFrame: Electron.WebFrameMain | null | undefined): boolean {
    if (!frame || !mainFrame) return false;
    try {
      if (!this.isTrustedRendererUrl(frame.url) || !this.isTrustedRendererUrl(mainFrame.url)) return false;
      const top = frame.top;
      return frame.processId === mainFrame.processId
        && frame.routingId === mainFrame.routingId
        && !!top
        && top.processId === mainFrame.processId
        && top.routingId === mainFrame.routingId;
    } catch {
      // A frame wrapper can become invalid while a renderer is crashing or
      // navigating. Treat that lifecycle race as an unauthorized sender.
      return false;
    }
  }

  /**
   * Authenticate every renderer-originated invoke at one shared boundary.
   * A WebContents identity alone is insufficient because Chromium can reuse
   * it across navigations; the main-frame pair, document generations, and
   * main-issued nonce must all match the current lifecycle.
   */
  private isTrustedRenderer(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent, value: unknown): boolean {
    const win = this.win;
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
    if (win.webContents.isDestroyed()) return false;
    try {
      if (win.webContents.isCrashed()) return false;
    } catch {
      return false;
    }
    const frame = event.senderFrame;
    const mainFrame = win.webContents.mainFrame;
    // WebFrameMain wrappers are not required to be object-identical across
    // getters. The process/routing pair is the stable frame identity and
    // rejects subframes even when they share a renderer process.
    if (!this.isTrustedRendererFrame(frame, mainFrame)) return false;
    const capability = parseRendererCapability(value);
    const current = this.currentPtyLifecycle();
    const identity = this.readIpcFrameIdentity(event);
    if (!capability || !current || !identity || this.rendererAwaitingNewFrame) return false;
    return capability.windowGeneration === current.windowGeneration
      && capability.rendererGeneration === current.rendererGeneration
      && capability.loadGeneration === current.loadGeneration
      && capability.nonce === current.nonce
      && capability.processId === identity.processId
      && capability.frameRoutingId === identity.frameRoutingId
      && capability.processId === current.processId
      && capability.frameRoutingId === current.frameRoutingId;
  }

  /** Register a privileged invoke handler behind the renderer capability gate. */
  private handleIpc(channel: string, listener: (...args: any[]) => any): void {
    electronIpcMain.handle(channel, (event, ...args) => {
      const capability = args.pop();
      if (!this.isTrustedRenderer(event, capability)) {
        // A reload/crash fence drops in-flight invokes from the outgoing
        // document. That is expected; throwing becomes a main-process error
        // for terminals:resize during the paint-watchdog reload.
        if (this.isStaleRendererDocument(capability)) return;
        throw new Error("unauthorized renderer");
      }
      return listener(event, ...args);
    });
  }

  /** True when the invoke is from a replaced or still-loading document. */
  private isStaleRendererDocument(value: unknown): boolean {
    if (this.rendererAwaitingNewFrame || this.rendererLoadPending) return true;
    const capability = parseRendererCapability(value);
    const current = this.currentPtyLifecycle();
    if (!capability || !current) return false;
    return capability.windowGeneration !== current.windowGeneration
      || capability.rendererGeneration !== current.rendererGeneration
      || capability.loadGeneration !== current.loadGeneration
      || capability.nonce !== current.nonce;
  }

  /** Issue the current document capability only to its exact main frame. */
  private rendererCapabilityFor(event: Electron.IpcMainEvent): RendererIpcCapability | null {
    const win = this.win;
    if (!win || win.isDestroyed() || event.sender !== win.webContents || win.webContents.isDestroyed()) return null;
    const frame = event.senderFrame;
    const mainFrame = win.webContents.mainFrame;
    if (!this.isTrustedRendererFrame(frame, mainFrame)) return null;
    const current = this.currentPtyLifecycle();
    const identity = this.readIpcFrameIdentity(event);
    if (!current || !identity || this.rendererAwaitingNewFrame) return null;
    if (
      identity.processId !== current.processId
      || identity.frameRoutingId !== current.frameRoutingId
    ) return null;
    try {
      if (win.webContents.isCrashed()) return null;
    } catch {
      return null;
    }
    return {
      windowGeneration: current.windowGeneration,
      rendererGeneration: current.rendererGeneration,
      loadGeneration: current.loadGeneration,
      nonce: current.nonce,
      processId: identity.processId,
      frameRoutingId: identity.frameRoutingId,
    };
  }

  // ---------------------------------------------------------------- window --

  private currentPtyDocument(): PtyDocumentIdentity | null {
    if (!this.win) return null;
    return {
      window: this.win,
      windowGeneration: this.rendererWindowGeneration,
      rendererGeneration: this.rendererGeneration,
      nonce: this.rendererDocumentNonce,
    };
  }

  private currentPtyLifecycle(): PtyLifecycleIdentity | null {
    const document = this.currentPtyDocument();
    if (!document) return null;
    return {
      ...document,
      loadGeneration: this.rendererLoadGeneration,
      processId: this.rendererProcessId,
      frameRoutingId: this.rendererFrameRoutingId,
    };
  }

  /** True only for the exact BrowserWindow and renderer document captured by a callback. */
  private isCurrentPtyDocument(
    win: BrowserWindow,
    windowGeneration: number,
    rendererGeneration: number,
    nonce = this.rendererDocumentNonce,
  ): boolean {
    return isPtyDocumentCurrent(this.currentPtyDocument(), {
      window: win,
      windowGeneration,
      rendererGeneration,
      nonce,
    });
  }

  /** True only for the exact document/load/frame process captured by a callback. */
  private isCurrentPtyLifecycle(
    win: BrowserWindow,
    windowGeneration: number,
    rendererGeneration: number,
    nonce: string,
    loadGeneration: number,
    processId: number,
    frameRoutingId: number,
  ): boolean {
    return isPtyLifecycleCurrent(this.currentPtyLifecycle(), {
      window: win,
      windowGeneration,
      rendererGeneration,
      nonce,
      loadGeneration,
      processId,
      frameRoutingId,
    });
  }

  private readPtyFrameIdentity(win: BrowserWindow): { processId: number; frameRoutingId: number } | null {
    try {
      const frame = win.webContents.mainFrame;
      const processId = frame?.processId ?? win.webContents.getProcessId();
      const frameRoutingId = frame?.routingId;
      if (
        !Number.isSafeInteger(processId)
        || processId < 1
        || !Number.isSafeInteger(frameRoutingId)
        || frameRoutingId < 1
      ) return null;
      return { processId, frameRoutingId };
    } catch {
      return null;
    }
  }

  private readNavigationFrameIdentity(
    win: BrowserWindow,
    details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    frameProcessId: number,
    frameRoutingId: number,
  ): { processId: number; frameRoutingId: number } | null {
    const processId = details.frame?.processId ?? frameProcessId;
    const routingId = details.frame?.routingId ?? frameRoutingId;
    if (
      !Number.isSafeInteger(processId)
      || processId < 1
      || !Number.isSafeInteger(routingId)
      || routingId < 1
    ) return this.readPtyFrameIdentity(win);
    return { processId, frameRoutingId: routingId };
  }

  private readGoneProcessIdentity(
    win: BrowserWindow,
    event: Electron.Event,
  ): { processId: number; frameRoutingId: number; explicit: boolean } | null {
    const eventRecord = event as unknown as Record<string, unknown>;
    const senderFrame = eventRecord.senderFrame as { processId?: unknown; routingId?: unknown } | null | undefined;
    const processId = typeof eventRecord.processId === "number"
      ? eventRecord.processId
      : typeof senderFrame?.processId === "number" ? senderFrame.processId : undefined;
    const frameRoutingId = typeof eventRecord.frameRoutingId === "number"
      ? eventRecord.frameRoutingId
      : typeof senderFrame?.routingId === "number" ? senderFrame.routingId : undefined;
    if (
      typeof processId === "number"
      && Number.isSafeInteger(processId)
      && processId >= 1
      && typeof frameRoutingId === "number"
      && Number.isSafeInteger(frameRoutingId)
      && frameRoutingId >= 1
    ) return { processId, frameRoutingId, explicit: true };
    if (this.rendererProcessId >= 1 && this.rendererFrameRoutingId >= 1) {
      return {
        processId: this.rendererProcessId,
        frameRoutingId: this.rendererFrameRoutingId,
        explicit: false,
      };
    }
    const current = this.readPtyFrameIdentity(win);
    if (current) return { ...current, explicit: false };
    return null;
  }

  /** Read the exact process/frame pair that sent a renderer IPC message. */
  private readIpcFrameIdentity(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): { processId: number; frameRoutingId: number } | null {
    const processId = event.senderFrame?.processId ?? event.processId;
    const frameRoutingId = event.senderFrame?.routingId ?? event.frameId;
    if (
      !Number.isSafeInteger(processId)
      || processId < 1
      || !Number.isSafeInteger(frameRoutingId)
      || frameRoutingId < 1
    ) return null;
    return { processId, frameRoutingId };
  }

  private resetPtyDocument(
    windowGeneration: number,
    opts: { processId: number; frameRoutingId: number; awaitingNewFrame: boolean; crashedFrame: { processId: number; frameRoutingId: number } | null },
  ): true {
    this.rendererReady = false;
    this.rendererGeneration = ++rendererGenerationSeq;
    this.rendererDocumentNonce = randomUUID();
    this.editorDraftSession.reset();
    this.rendererLoadGeneration = ++rendererLoadGenerationSeq;
    this.rendererProcessId = opts.processId;
    this.rendererFrameRoutingId = opts.frameRoutingId;
    this.rendererLoadPending = true;
    this.rendererAwaitingNewFrame = opts.awaitingNewFrame;
    this.rendererCrashedFrame = opts.crashedFrame;
    this.runtime.detachViewer(windowGeneration, this.rendererGeneration);
    this.rendererPendingLoad = this.currentPtyLifecycle();
    return true;
  }

  /** Fence all queued delivery before a renderer document is replaced. */
  private advancePtyDocument(
    win: BrowserWindow,
    windowGeneration: number,
    processId = this.rendererProcessId,
    frameRoutingId = this.rendererFrameRoutingId,
  ): boolean {
    if (
      this.disposed
      || this.win !== win
      || this.rendererWindowGeneration !== windowGeneration
      || win.isDestroyed()
    ) return false;
    return this.resetPtyDocument(windowGeneration, {
      processId,
      frameRoutingId,
      awaitingNewFrame: false,
      crashedFrame: null,
    });
  }

  /**
   * Invalidate one crashed document and wait for Chromium's next main-frame
   * navigation to bind the replacement frame. Keeping the process/routing
   * fields at zero is intentional: delayed callbacks from the crashed frame
   * cannot satisfy the replacement load predicate before that navigation.
   */
  private invalidateCrashedPtyDocument(
    win: BrowserWindow,
    windowGeneration: number,
    processId: number,
    frameRoutingId: number,
  ): boolean {
    const current = this.currentPtyLifecycle();
    if (
      !current
      || !this.isCurrentPtyLifecycle(
        win,
        windowGeneration,
        current.rendererGeneration,
        current.nonce,
        current.loadGeneration,
        processId,
        frameRoutingId,
      )
    ) return false;
    return this.resetPtyDocument(windowGeneration, {
      processId: 0,
      frameRoutingId: 0,
      awaitingNewFrame: true,
      crashedFrame: { processId, frameRoutingId },
    });
  }

  /** Begin a helper-triggered reload without borrowing the old frame pair. */
  private beginPtyDocumentReload(win: BrowserWindow, windowGeneration: number): boolean {
    const current = this.currentPtyLifecycle();
    if (
      !current
      || !this.isCurrentPtyDocument(win, windowGeneration, current.rendererGeneration)
      || win.isDestroyed()
    ) return false;
    return this.resetPtyDocument(windowGeneration, {
      processId: 0,
      frameRoutingId: 0,
      awaitingNewFrame: true,
      crashedFrame: null,
    });
  }

  /** The only path allowed to request a renderer reload. */
  private reloadPtyDocument(win: BrowserWindow, windowGeneration: number): boolean {
    if (!this.beginPtyDocumentReload(win, windowGeneration)) return false;
    try {
      win.webContents.reload();
      return true;
    } catch {
      return false;
    }
  }

  async createWindow(): Promise<void> {
    if (this.disposed || (this.win && !this.win.isDestroyed())) return;
    // Dev runs the Electron binary, whose Dock icon is Electron's. The
    // packaged bundle carries the Termina icon; override the Dock here.
    if (!app.isPackaged) {
      const icon = join(__dirname, "..", "build", "icon.png");
      try {
        app.dock?.setIcon(icon);
      } catch {
        /* the icon is optional in dev */
      }
    }
    nativeTheme.themeSource = this.preferences.theme === "light" ? "light" : "dark";
    const win = new BrowserWindow(appWindowOptions({
      theme: this.preferences.theme,
      hidden: E2E_HIDDEN_WINDOW,
      preload: join(__dirname, "preload.cjs"),
    }));
    const windowGeneration = ++rendererWindowGenerationSeq;
    const rendererGeneration = ++rendererGenerationSeq;
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    this.configureTrustedRendererTarget(devUrl);
    this.win = win;
    this.runtime.openWindow(windowGeneration);
    this.rendererWindowGeneration = windowGeneration;
    this.rendererGeneration = rendererGeneration;
    this.rendererDocumentNonce = randomUUID();
    this.rendererReady = false;
    this.rendererLoadGeneration = ++rendererLoadGenerationSeq;
    // Do not borrow a pre-navigation frame pair. The first
    // did-start-navigation callback binds the issued nonce to its exact
    // main-frame process/routing identity.
    this.rendererProcessId = 0;
    this.rendererFrameRoutingId = 0;
    this.rendererLoadPending = true;
    this.rendererAwaitingNewFrame = true;
    this.rendererCrashedFrame = null;
    this.rendererPendingLoad = this.currentPtyLifecycle();
    this.runtime.detachViewer(windowGeneration, rendererGeneration);
    win.removeMenu();
    attachAppWindowSecurity(win);

    // Keep: close/nav/crash fencing mutates TerminaApp PTY document generations.
    // Attach lifecycle listeners before loading.  PTY output can arrive while
    // the first document or a reload is still being parsed; it stays in the
    // bounded egress queues until the new renderer has finished loading.
    let closeReady = false;
    win.on("close", (event) => {
      if (this.disposed || closeReady) return;
      event.preventDefault();
      // An admitted action can run for minutes: hide now, close once it drains.
      // Reopening during the drain lifts the fence and shows this same window.
      win.hide();
      void this.runtime.prepareWindowClose(windowGeneration).then(() => {
        if (this.win !== win || win.isDestroyed() || !this.runtime.windowIsClosing(windowGeneration)) return;
        closeReady = true;
        win.close();
      });
    });
    win.on("closed", () => {
      if (this.win !== win || this.rendererWindowGeneration !== windowGeneration) return;
      this.rendererReady = false;
      this.rendererLoadPending = false;
      this.rendererAwaitingNewFrame = false;
      this.rendererCrashedFrame = null;
      this.rendererPendingLoad = null;
      this.runtime.detachViewer(windowGeneration, this.rendererGeneration);
      this.disposeWebPreview();
      this.win = null;
      this.stopPaintWatchdog();
    });
    win.webContents.on("will-frame-navigate", (details) => {
      if (this.disposed || this.win !== win || this.rendererWindowGeneration !== windowGeneration || win.isDestroyed()) return;
      // PDF subframes have no application capability. The media protocol
      // validates workspace access; all other subframe navigation stays denied.
      if (!details.isMainFrame && isPdfPreviewUrl(details.url)) return;
      if (!details.isMainFrame || !this.isTrustedRendererUrl(details.url)) {
        details.preventDefault();
        return;
      }
      // Chromium emits did-start-navigation before will-frame-navigate,
      // will-navigate, and will-redirect for renderer-initiated navigations
      // (such as location.reload()) and redirects. Re-entering
      // beginPtyDocumentReload once rendererLoadPending is already true would
      // zero the newly bound frame pair and strand rendererAwaitingNewFrame.
      if (!this.rendererAwaitingNewFrame && !this.rendererLoadPending) {
        this.beginPtyDocumentReload(win, windowGeneration);
      }
    });
    // The bridge is privileged: deny every foreign top-frame navigation
    // before Chromium can commit it, and revoke the old document capability
    // before an allowed app-document navigation starts.
    win.webContents.on("will-navigate", (event, url) => {
      if (this.disposed || this.win !== win || this.rendererWindowGeneration !== windowGeneration || win.isDestroyed()) return;
      if (!this.isTrustedRendererUrl(url)) {
        event.preventDefault();
        return;
      }
      if (!this.rendererAwaitingNewFrame && !this.rendererLoadPending) {
        this.beginPtyDocumentReload(win, windowGeneration);
      }
    });
    win.webContents.on("will-redirect", (event, url, _isInPlace, isMainFrame) => {
      if (this.disposed || this.win !== win || this.rendererWindowGeneration !== windowGeneration || win.isDestroyed()) return;
      if (!isMainFrame) {
        event.preventDefault();
        return;
      }
      if (!this.isTrustedRendererUrl(url)) {
        event.preventDefault();
        return;
      }
      if (!this.rendererAwaitingNewFrame && !this.rendererLoadPending) {
        this.beginPtyDocumentReload(win, windowGeneration);
      }
    });
    win.webContents.on("did-start-navigation", (details, _url, _isInPlace, _isMainFrame, frameProcessId, frameRoutingId) => {
      if (this.disposed || this.win !== win || this.rendererWindowGeneration !== windowGeneration || win.isDestroyed()) return;
      if (!details.isMainFrame || details.isSameDocument) return;
      // A new renderer document loses every preview tab. Close the native
      // views with it instead of leaving them composited over the fresh UI.
      this.disposeWebPreview();
      if (!this.isTrustedRendererUrl(details.url)) {
        // will-navigate/will-redirect normally prevent this path. Keep the
        // second guard for programmatic/redirect edge cases: once a foreign
        // document begins, its old capability is revoked before commit.
        if (!this.rendererAwaitingNewFrame) this.beginPtyDocumentReload(win, windowGeneration);
        try {
          win.webContents.stop();
        } catch {
          /* The navigation may already have torn down WebContents. */
        }
        return;
      }
      const identity = this.readNavigationFrameIdentity(win, details, frameProcessId, frameRoutingId);
      if (!identity) return;
      // Every non-same-document main-frame navigation is a new document
      // boundary, even when Chromium reuses the same process/routing pair.
      // The pending reload/crash path already minted its nonce before this
      // event; bind that nonce to the first replacement frame. Generic
      // finish/failure events below cannot mint or consume a token.
      if (this.rendererAwaitingNewFrame) {
        if (
          (this.rendererCrashedFrame
            && this.rendererCrashedFrame.processId === identity.processId
            && this.rendererCrashedFrame.frameRoutingId === identity.frameRoutingId)
        ) return;
        this.rendererProcessId = identity.processId;
        this.rendererFrameRoutingId = identity.frameRoutingId;
        this.rendererAwaitingNewFrame = false;
        this.rendererCrashedFrame = null;
        this.rendererPendingLoad = this.currentPtyLifecycle();
        return;
      }
      // A user/programmatic navigation that was not initiated by one of the
      // helpers also replaces the document at this exact main-frame boundary.
      this.advancePtyDocument(win, windowGeneration, identity.processId, identity.frameRoutingId);
    });
    win.webContents.on("did-navigate", (_event, url) => {
      if (this.disposed || this.win !== win || this.rendererWindowGeneration !== windowGeneration || win.isDestroyed()) return;
      const mainFrameUrl = (() => {
        try {
          return win.webContents.mainFrame?.url;
        } catch {
          return null;
        }
      })();
      if (!this.isTrustedRendererUrl(url) || !this.isTrustedRendererUrl(mainFrameUrl)) {
        if (!this.rendererAwaitingNewFrame) this.beginPtyDocumentReload(win, windowGeneration);
        return;
      }
      const identity = this.readPtyFrameIdentity(win);
      if (!identity) return;
      if (
        this.rendererCrashedFrame
        && this.rendererCrashedFrame.processId === identity.processId
        && this.rendererCrashedFrame.frameRoutingId === identity.frameRoutingId
      ) return;
      // Commit can swap the main RenderFrameHost between did-start-navigation
      // and did-navigate, or commit a navigation whose frame was still pending.
      // Keep the bound frame pair aligned with the committed mainFrame before
      // preload requests renderer:capability, without mutating readiness.
      if (
        this.rendererAwaitingNewFrame
        || (this.rendererLoadPending
          && (this.rendererProcessId !== identity.processId
            || this.rendererFrameRoutingId !== identity.frameRoutingId))
      ) {
        this.rendererProcessId = identity.processId;
        this.rendererFrameRoutingId = identity.frameRoutingId;
        this.rendererAwaitingNewFrame = false;
        this.rendererCrashedFrame = null;
        this.rendererPendingLoad = this.currentPtyLifecycle();
      }
    });
    win.webContents.on("did-frame-finish-load", (_event, isMainFrame, frameProcessId, frameRoutingId) => {
      if (this.disposed || this.win !== win || this.rendererWindowGeneration !== windowGeneration || win.isDestroyed()) return;
      if (!isMainFrame || !this.rendererLoadPending || this.rendererAwaitingNewFrame) return;
      const current = this.currentPtyLifecycle();
      const pending = this.rendererPendingLoad;
      // The frame pair and current load generation are useful for rejecting
      // unrelated frames, but this callback has no document token. Even an
      // exact same-pair callback is ambiguous, so readiness changes only in
      // the nonce-bearing pty:ready handler below.
      if (!current || !pending || !isPtyFrameEventCurrent(current, pending, frameProcessId, frameRoutingId)) return;
    });
    win.webContents.on("did-fail-load", (_event, _errorCode, _errorDescription, _validatedURL, isMainFrame, frameProcessId, frameRoutingId) => {
      if (this.disposed || this.win !== win || this.rendererWindowGeneration !== windowGeneration || win.isDestroyed()) return;
      if (!isMainFrame || !this.rendererLoadPending || this.rendererAwaitingNewFrame) return;
      const current = this.currentPtyLifecycle();
      const pending = this.rendererPendingLoad;
      // The pending snapshot includes the navigation/load generation. The
      // event-specific main-frame process/routing pair must match it too;
      // delayed failures from a prior same-WebContents document are inert.
      // An exact same-pair failure is still ambiguous, so fail closed rather
      // than mutating readiness; the replacement's nonce-bearing ready proof
      // remains the only state-changing path.
      if (!current || !pending || !isPtyFrameEventCurrent(current, pending, frameProcessId, frameRoutingId)) return;
    });
    win.webContents.on("render-process-gone", (event, details) => {
      if (this.disposed || this.win !== win || this.rendererWindowGeneration !== windowGeneration || win.isDestroyed()) return;
      const current = this.currentPtyLifecycle();
      const identity = this.readGoneProcessIdentity(win, event);
      if (!current || !identity || !this.isCurrentPtyLifecycle(
        win,
        windowGeneration,
        this.rendererGeneration,
        this.rendererDocumentNonce,
        current.loadGeneration,
        identity.processId,
        identity.frameRoutingId,
      )) return;
      // Electron's public render-process-gone payload does not include a
      // process id. In that form only a currently crashed WebContents is
      // actionable; a delayed old-process event after a healthy replacement
      // is ignored. Test/instrumented payloads may provide explicit ids.
      if (!identity.explicit) {
        try {
          if (!win.webContents.isCrashed()) return;
        } catch {
          return;
        }
      }
      console.warn(`[main] renderer gone: ${details.reason}`);
      if (!this.invalidateCrashedPtyDocument(win, windowGeneration, identity.processId, identity.frameRoutingId)) return;
      try {
        win.webContents.reload();
      } catch {
        /* The crashed WebContents may already be destroyed. */
      }
    });

    if (devUrl) {
      await win.loadURL(devUrl);
      if (process.env.TERMINA_DEVTOOLS) win.webContents.openDevTools({ mode: "detach" });
    } else {
      await win.loadFile(join(__dirname, "..", "dist-renderer", "index.html"));
    }
    this.startPaintWatchdog();
    this.buildMenu();
  }

  /**
   * Blank the menu accelerators a focused core TUI owns (Ctrl+P next model,
   * Ctrl+R history search) so those chords reach the pty. Menu clicks still
   * run the command; anything else keeps its chord.
   */
  private tuiScopedAccelerator(value: string | undefined): string | undefined {
    if (!value || !this.coreTerminalFocused) return value;
    const resolved = value.replace("CmdOrCtrl", process.platform === "darwin" ? "Cmd" : "Ctrl");
    return isTuiOwnedShortcut(resolved) ? undefined : value;
  }

  private buildMenu(): void {
    const slot = this.coreTerminalFocused ? 1 : 0;
    const cached = this.menuCache[slot];
    if (cached) {
      Menu.setApplicationMenu(cached);
      return;
    }
    const send = (command: CommandId) => () => this.send("menu:command", { command });
    const shortcut = (command: ShortcutCommand): string | undefined => this.tuiScopedAccelerator(this.shortcutMap[command] || undefined);
    const update = updateMenuCopy(
      this.appUpdater?.getState() ?? { status: "disabled", currentVersion: app.getVersion() },
    );
    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: "Termina",
        submenu: [
          { role: "about" },
          {
            id: "app-update",
            label: update.label,
            enabled: update.enabled,
            click: () => void this.handleUpdateMenuAction(),
          },
          {
            id: "cli-install",
            label: "Install 'termina' command in PATH…",
            click: () => void this.handleInstallCli(),
          },
          { type: "separator" },
          { label: "Settings…", accelerator: shortcut("open-settings"), click: send("open-settings") },
          { type: "separator" },
          { role: "services", submenu: [] },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "File",
        submenu: [
          { label: "Open Folder…", accelerator: shortcut("open-folder"), click: () => void this.openFolder() },
          { type: "separator" },
          { label: "New File…", accelerator: shortcut("new-file"), click: send("new-file") },
          { label: "New Folder…", accelerator: shortcut("new-folder"), click: send("new-folder") },
          { label: "Rename…", accelerator: shortcut("rename"), click: send("rename") },
          { label: "Delete…", accelerator: shortcut("delete"), click: send("delete") },
          { type: "separator" },
          { label: "Refresh Explorer", accelerator: shortcut("refresh"), click: send("refresh") },
          { type: "separator" },
          { label: "Save", accelerator: shortcut("save"), click: send("save") },
          { label: "Save All", accelerator: shortcut("save-all"), click: send("save-all") },
          { type: "separator" },
          { label: "Close Window", accelerator: shortcut("close-window"), role: "close" },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { label: "Undo", accelerator: shortcut("undo"), click: send("undo") },
          { label: "Redo", accelerator: shortcut("redo"), click: send("redo") },
          { type: "separator" },
          // Cut/Copy/Paste route through the focused surface: the terminal
          // owns a canvas selection no system role can read, and Monaco's
          // EditContext renderer has no focused textarea for a native
          // cut/copy/paste to act on. System roles would eat the keystroke
          // and then no-op in the editor.
          { label: "Cut", accelerator: shortcut("cut"), click: send("cut") },
          { label: "Copy", accelerator: shortcut("copy"), click: send("copy") },
          { label: "Paste", accelerator: shortcut("paste"), click: send("paste") },
          { role: "pasteAndMatchStyle" },
          { role: "delete" },
          { type: "separator" },
          { label: "Select All", accelerator: shortcut("select-all"), click: send("select-all") },
        ],
      },
      {
        label: "Terminal",
        submenu: [
          { label: "New terminal", accelerator: shortcut("new-terminal"), click: send("new-terminal") },
          { label: "Close Terminal", accelerator: shortcut("close-terminal"), click: () => void this.closeActiveTerminal() },
          { type: "separator" },
          { label: "Next Terminal", accelerator: shortcut("next-terminal"), click: send("next-terminal") },
          { label: "Previous Terminal", accelerator: shortcut("previous-terminal"), click: send("previous-terminal") },
          { label: "Find in Terminal…", accelerator: shortcut("terminal-find"), click: send("terminal-find") },
          { type: "separator" },
          { label: "Send Ctrl+C (abort)", accelerator: shortcut("abort-terminal"), click: () => void this.abortActive() },
          {
            label: "Show Thinking",
            type: "checkbox",
            checked: this.preferences.showThinking,
            click: (item) => {
              item.checked = this.preferences.showThinking;
              send("toggle-thinking")();
            },
          },
        ],
      },
      {
        label: "View",
        submenu: [
          {
            label: "Layout",
            submenu: [
              { label: "Terminal Left", accelerator: shortcut("layout-terminal-left"), click: send("layout-terminal-left") },
              { label: "Terminal Right", accelerator: shortcut("layout-terminal-right"), click: send("layout-terminal-right") },
              { label: "Terminal Top", accelerator: shortcut("layout-terminal-top"), click: send("layout-terminal-top") },
              { label: "Terminal Bottom", accelerator: shortcut("layout-terminal-bottom"), click: send("layout-terminal-bottom") },
              { type: "separator" },
              { label: "Terminal Fullscreen", accelerator: shortcut("fullscreen"), click: send("fullscreen") },
            ],
          },
          { label: "Toggle Explorer", accelerator: shortcut("toggle-explorer"), click: send("toggle-explorer") },
          { label: "Toggle Terminal", accelerator: shortcut("toggle-terminal"), click: send("toggle-terminal") },
          { label: "Toggle Editor", accelerator: shortcut("toggle-editor"), click: send("toggle-editor") },
          { label: "Toggle Modified Panel", accelerator: shortcut("toggle-modified"), click: send("toggle-modified") },
          { label: "Attention across all projects", accelerator: shortcut("attention"), click: send("attention") },
          { label: "Next Project", accelerator: shortcut("next-project"), click: send("next-project") },
          { label: "Previous Project", accelerator: shortcut("previous-project"), click: send("previous-project") },
          { label: "Search Sessions…", accelerator: shortcut("session-search"), click: send("session-search") },
          { label: "Quick Open…", accelerator: shortcut("quick-open"), click: send("quick-open") },
          { label: "Search File Contents…", accelerator: shortcut("content-search"), click: send("content-search") },
          { label: "Command Palette…", accelerator: shortcut("command-palette"), click: send("command-palette") },
          { type: "separator" },
          { label: "Toggle DevTools", accelerator: "Alt+Cmd+I", role: "toggleDevTools" },
          { label: "Reload", accelerator: this.tuiScopedAccelerator("CmdOrCtrl+R"), role: "reload" },
          { type: "separator" },
          { label: "Zoom In", role: "zoomIn" },
          { label: "Zoom Out", role: "zoomOut" },
          { label: "Reset Zoom", role: "resetZoom" },
        ],
      },
    ];
    const menu = Menu.buildFromTemplate(template);
    this.menuCache[slot] = menu;
    Menu.setApplicationMenu(menu);
  }

  private applyUpdateMenu(): void {
    this.menuCache = [null, null];
    this.buildMenu();
  }

  private handleUpdateMenuAction(): void {
    const copy = updateMenuCopy(
      this.appUpdater?.getState() ?? { status: "disabled", currentVersion: app.getVersion() },
    );
    if (copy.kind === "install") void this.installAppUpdate();
    else if (copy.kind === "check") void this.checkAppUpdateFromMenu();
  }

  private async handleInstallCli(): Promise<void> {
    const win = this.win && !this.win.isDestroyed() ? this.win : undefined;
    if (isCliCommandInstalled()) {
      const choice = await dialog.showMessageBox(win ?? ({} as Electron.BrowserWindow), {
        type: "question",
        title: "Termina CLI Launcher",
        message: "The 'termina' command is already installed in your PATH.",
        detail: "Would you like to reinstall/repair the launcher or remove it from your PATH?",
        buttons: ["Reinstall / Repair", "Uninstall", "Cancel"],
        defaultId: 0,
        cancelId: 2,
      });
      if (choice.response === 0) {
        const res = await installCliCommand();
        if (res.ok) {
          const payload = {
            type: "info" as const,
            title: "Shell Command Reinstalled",
            message: "The 'termina' command was reinstalled successfully.",
            detail: `Installed in ${res.path ?? "/usr/local/bin/termina"}.\n\nYou can open any folder in Termina by running:\n  termina .\nin your terminal.`,
          };
          if (win) await dialog.showMessageBox(win, payload);
          else await dialog.showMessageBox(payload);
        } else {
          const payload = {
            type: "error" as const,
            title: "Install Failed",
            message: "Could not reinstall 'termina' command in PATH.",
            detail: res.error ?? "Unknown error",
          };
          if (win) await dialog.showMessageBox(win, payload);
          else await dialog.showMessageBox(payload);
        }
      } else if (choice.response === 1) {
        const res = await uninstallCliCommand();
        if (res.ok) {
          const payload = {
            type: "info" as const,
            title: "Shell Command Uninstalled",
            message: "The 'termina' command was removed from PATH.",
          };
          if (win) await dialog.showMessageBox(win, payload);
          else await dialog.showMessageBox(payload);
        } else {
          const payload = {
            type: "error" as const,
            title: "Uninstall Failed",
            message: "Could not remove 'termina' command from PATH.",
            detail: res.error ?? "Unknown error",
          };
          if (win) await dialog.showMessageBox(win, payload);
          else await dialog.showMessageBox(payload);
        }
      }
      return;
    }

    const res = await installCliCommand();
    if (res.ok) {
      const payload = {
        type: "info" as const,
        title: "Shell Command Installed",
        message: "The 'termina' command was installed successfully.",
        detail: `Installed in ${res.path ?? "/usr/local/bin/termina"}.\n\nYou can now open any folder in Termina by running:\n  termina .\nin your terminal.`,
      };
      if (win) await dialog.showMessageBox(win, payload);
      else await dialog.showMessageBox(payload);
    } else {
      const payload = {
        type: "error" as const,
        title: "Install Failed",
        message: "Could not install 'termina' command in PATH.",
        detail: res.error ?? "Unknown error",
      };
      if (win) await dialog.showMessageBox(win, payload);
      else await dialog.showMessageBox(payload);
    }
  }

  private setKeyboardShortcuts(raw: unknown): ShortcutMap {
    this.shortcutMap = sanitizeShortcutMap(raw, {} as ShortcutMap);
    this.menuCache = [null, null];
    this.buildMenu();
    return { ...this.shortcutMap };
  }

  /** Renderer focus scope for menu accelerators. Rebuilds only on change: focus flips constantly, and a rebuild per flip would churn the native menu. */
  private setCoreTerminalFocused(raw: unknown): void {
    if (typeof raw !== "boolean") throw new Error("invalid terminal focus flag");
    if (this.coreTerminalFocused === raw) return;
    this.coreTerminalFocused = raw;
    this.buildMenu();
  }

  private async commitPreferencePatch(patch: Partial<AppPreferences>, activateShortcuts: boolean, confirmReset = false): Promise<AppPreferences> {
    const operation = this.preferenceCommits.then(async () => {
      const candidate = normalizeAppPreferences({ ...this.preferences, ...patch });
      if (!Object.prototype.hasOwnProperty.call(patch, "openProjects")) {
        candidate.openProjects = this.preferences.openProjects;
      }
      if (!Object.prototype.hasOwnProperty.call(patch, "activeProject")) {
        candidate.activeProject = this.preferences.activeProject;
      }
      await this.preferencesStore.save(candidate, confirmReset ? { confirmReset: true } : undefined);
      const thinkingChanged = this.preferences.showThinking !== candidate.showThinking;
      const companionChanged = this.preferences.companionEnabled !== candidate.companionEnabled
        || this.preferences.companionBindMode !== candidate.companionBindMode
        || this.preferences.companionPort !== candidate.companionPort;
      // The menu reads the active shortcut map and the thinking flag only:
      // recent files, open projects, and theme-only patches skip the rebuild.
      const shortcutsChanged = activateShortcuts
        && JSON.stringify(this.shortcutMap) !== JSON.stringify(candidate.shortcuts);
      this.preferences = candidate;
      nativeTheme.themeSource = candidate.theme === "light" ? "light" : "dark";
      if (activateShortcuts) this.shortcutMap = { ...candidate.shortcuts };
      if (shortcutsChanged || thinkingChanged) {
        this.menuCache = [null, null];
        this.buildMenu();
      }
      if (thinkingChanged) {
        const seq = candidate.showThinking ? SHOW_THINKING_CSI : HIDE_THINKING_CSI;
        for (const inst of this.runtime.values()) {
          if (inst.type === "agent") inst.pty.write(seq);
        }
      }
      if (companionChanged) {
        await this.syncCompanionServer();
      }
      return { ...candidate, shortcuts: { ...candidate.shortcuts } };
    });
    this.preferenceCommits = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async updatePreferences(raw: unknown, activateShortcuts: boolean): Promise<AppPreferences> {
    const patch = normalizeUserPreferencePatch(raw && typeof raw === "object" && raw !== null && "patch" in raw
      ? (raw as { patch: unknown }).patch
      : raw);
    const activate = raw && typeof raw === "object" && raw !== null && "activateShortcuts" in raw
      ? (raw as { activateShortcuts?: boolean }).activateShortcuts === true
      : activateShortcuts;
    // "Reset all" is the explicit user confirmation that overwrites an
    // unreadable prefs file; every other save refuses until then.
    const reset = raw && typeof raw === "object" && raw !== null && "confirmReset" in raw
      ? (raw as { confirmReset?: boolean }).confirmReset === true
      : false;
    try {
      return await this.commitPreferencePatch(patch, activate, reset);
    } catch (err) {
      // The interactive settings path asks once before replacing a damaged
      // file, so settings never go permanently unwritable. Background
      // commits bypass this method and keep failing closed until then.
      if (!reset && this.isPrefsResetRefusal(err) && (await this.confirmPrefsReset())) {
        return this.commitPreferencePatch(patch, activate, true);
      }
      throw err;
    }
  }

  /** True when the prefs store refused a save pending reset confirmation. */
  private isPrefsResetRefusal(err: unknown): boolean {
    return err instanceof Error && err.message.includes("until reset is confirmed");
  }

  /**
   * Destructive confirm for replacing a damaged prefs file. Headless (no
   * window) refuses: the damaged file must never be silently replaced.
   */
  private async confirmPrefsReset(): Promise<boolean> {
    const win = this.win && !this.win.isDestroyed() ? this.win : undefined;
    if (!win) return false;
    const res = await dialog.showMessageBox(win, {
      type: "warning",
      title: "Settings file is damaged",
      message: "Termina could not read your settings file, so changes cannot be saved.",
      detail: "Reset settings to defaults and replace the damaged file?",
      buttons: ["Reset to defaults", "Cancel"],
      defaultId: 1,
      cancelId: 1,
    });
    return res.response === 0;
  }

  // ------------------------------------------------------------- terminals --

  // ---------------------------------------------------------- workspaces ---

  /** The opened project's workspace, or null when no folder is open. */
  private primaryWorkspace(project?: ProjectState): WorkspaceState | null {
    const owner = project ?? this.project();
    if (!owner) return null;
    return primaryWorkspaceOf(owner.workspaces.values());
  }

  /** The workspace a terminal works in. Missing ownership fails closed. */
  private workspaceOfTerminal(inst: AgentTerminalInstance): WorkspaceState | null {
    const owner = this.projectOfTerminal(inst.id);
    return owner?.workspaces.get(inst.workspaceId) ?? null;
  }

  /** Terminals that share a source tree (dispatch workers plus the owner).
   *  A closed terminal stays listed while it still has undrained moment work. */
  private terminalsOnWorkspace(ws: WorkspaceState): AgentTerminalInstance[] {
    const out: AgentTerminalInstance[] = [];
    for (const id of ws.terminalIds) {
      const inst = this.runtime.get(id);
      if (!inst) continue;
      if (inst.closed && inst.momentDots.length === 0 && inst.pendingHints.size === 0) continue;
      out.push(inst);
    }
    return out;
  }

  /** The user-edit map of a workspace (WORLDLINES §6.2: one per workspace). */
  private userEditsOf(ws: WorkspaceState): Map<string, UserEdit> {
    let m = this.userEditsByWorkspace.get(ws.id);
    if (!m) {
      m = new Map();
      this.userEditsByWorkspace.set(ws.id, m);
    }
    return m;
  }

  /** Create a workspace in a project and start its watcher. The primary
   *  workspace sets the project cwd used by the renderer-facing APIs. */
  private createWorkspace(project: ProjectState, root: string, primary: boolean): WorkspaceState {
    const ws: WorkspaceState = {
      ...newWorkspaceState(root, primary),
      canonicalRoot: primary ? project.canonicalRoot : root,
    };
    project.workspaces.set(ws.id, ws);
    this.workspaceOwners.set(ws.id, project.id);
    if (primary) project.cwd = root;
    ws.watcher = this.startWatcher(ws);
    if (primary) this.initRecording(project, ws);
    return ws;
  }

  /**
   * Create the app-owned snapshot store and run the initial index capture
   * (WORLDLINES §6.4). Runs do not record until the index finishes.
   */
  private initRecording(project: ProjectState, ws: WorkspaceState): void {
    if (project.storePromise) return;
    const rendererTarget = this.captureRendererSendTarget();
    const promise = (async (): Promise<SnapshotStore | null> => {
      const storeRoot = await this.canonicalPath(ws.root);
      // v2 keys the store by the opened folder. Older stores captured the
      // Git top-level for a subdirectory path and must not mix with this.
      project.storeDir = join(
        this.userDataDir,
        "worldlines",
        createHash("sha256").update(`v2:${storeRoot}`).digest("hex").slice(0, 16),
      );
      const classified = await classifyOpenedGitRoot(ws.root);
      if (!classified.ok) {
        ws.recordError = classified.reason;
        this.pushRecorderForWorkspace(ws, "paused", rendererTarget);
        return null;
      }
      const top = classified.top;
      if (!captureRootInRepo(storeRoot, await this.canonicalPath(top))) {
        ws.recordError = "the opened folder is not inside a Git repository";
        this.pushRecorderForWorkspace(ws, "paused", rendererTarget);
        return null;
      }
      const gitDir = await gitCommonDir(ws.root);
      const fmt = await gitObjectFormat(ws.root);
      if (!gitDir) {
        ws.recordError = "the opened folder has no Git directory";
        this.pushRecorderForWorkspace(ws, "paused", rendererTarget);
        return null;
      }
      // Capture the opened folder. A Git subdirectory is a valid project.
      // v2: older stores captured the Git top-level for the same folder key.
      const store = await SnapshotStore.create(project.storeDir!, storeRoot, gitDir, fmt);
      try {
        const state = await store.capture(await gitHead(ws.root), null);
        ws.lastStateCommit = state.commit;
        this.pushRecorderForWorkspace(ws, "ready", rendererTarget);
      } catch (err) {
        // Keep the store so a later capture can retry. Rejecting here
        // leaves every storePromise waiter failed and surfaces as an
        // unhandled core rejection while the editor stays locked.
        ws.recordError = err instanceof Error ? err.message : String(err);
        this.pushRecorderForWorkspace(ws, "paused", rendererTarget);
        console.warn(`[main] initial workspace capture failed: ${ws.recordError}`);
      }
      return store;
    })();
    ws.indexReady = promise.then(
      () => {
        ws.indexDone = true;
      },
      (err) => {
        ws.recordError = err instanceof Error ? err.message : String(err);
        ws.indexDone = true;
      },
    );
    project.storePromise = promise;
  }

  /** Recorder state for every agent terminal of a workspace. */
  private pushRecorderForWorkspace(ws: WorkspaceState, state: RecorderState, expected?: PtyRendererSendTarget | null): void {
    for (const id of ws.terminalIds) {
      const inst = this.runtime.get(id);
      if (inst && inst.type === "agent") this.setRecorderState(inst, state, expected);
    }
  }

  // ------------------------------------------------- trust (WORLDLINES §6.7) ----

  /** The trust-sensitive resource hashes, computed off the main thread. */
  private async computeTrustHashes(project: ProjectState): Promise<Record<string, string>> {
    const agentDir = join(homedir(), ".termina", "agent");
    return trustResourceHashes(agentDir, project.cwd ? resolve(project.cwd) : null);
  }

  /**
   * Create the worldline manager of one project. Depends on app paths
   * that exist only after the app creates the window.
   */
  /** Cached host path resolution (realpath + PATH lookup). */
  private paths = new PathLookup();

  /** Bounded GitHub issue/PR intake. Declared after `paths` because the gh
   *  resolver reads it during field initialization. Nothing touches disk. */
  private githubIntake = new GithubIntakeService({
    fetchFn: (input, init) => net.fetch(
      typeof input === "string" ? input : input instanceof URL ? input.href : input,
      init,
    ),
    getRemotes: (root) => gitRemotes(root),
    resolveGhToken: createDefaultGhTokenResolver(this.paths),
    pathExists: (absPath) => existsSync(absPath),
  });

  /** In-flight worldline inits by project id. The sync guard below used to be
   * atomic; the canonical-path await in construction is not, so concurrent
   * agent_start events for one project must share a single construction. */
  private worldlineInits = new Map<string, Promise<void>>();
  private worldlineRecovery: Promise<void> | null = null;

  /** The shared worlds root is recovered before any project can create candidates. */
  private recoverWorldlineComparisons(sweep: () => Promise<void>): Promise<void> {
    this.worldlineRecovery ??= Promise.resolve().then(sweep);
    return this.worldlineRecovery;
  }

  private initWorldlines(project: ProjectState): Promise<void> {
    if (project.worldlines) return Promise.resolve();
    const pending = this.worldlineInits.get(project.id);
    if (pending) return pending;
    const task = (async () => {
      if (project.worldlines) return;
      project.worldlines = new WorldlineManager({
        worldsRoot: this.worldsRoot,
        recoverStaleComparisons: (sweep) => this.recoverWorldlineComparisons(sweep),
        // The canonical primary root: the sandbox compares canonical paths.
        primaryRoot: await this.canonicalPath(this.primaryWorkspace(project)?.root ?? project.cwd ?? homedir()),
      primaryRootIdentity: project.primaryRootIdentity,
      realHome: homedir(),
      userData: this.userDataDir,
      primaryEventsDir: this.eventsDir,
      agentCorePath: coreEngineBinary(),
      electronExecPath: process.execPath,
      candidateEnv: (provider) => candidateEnv(provider),
      showThinking: () => this.preferences.showThinking,
      getStore: async () => {
        const store = await project.storePromise;
        return store;
      },
      // The sandboxed core loads the app-owned agent-core copy, the
      // electron binary, and the node binary.
      appReadPaths: () => worldlineAppReadPaths(coreEngineBinary(), this.paths),
      forkCoreSession: (opts, callOptions) => this.sessionFork.forkCore(opts, callOptions),
      buildExportPatch: (files) =>
        this.sessionFork.exportPatch({ files }).then((result) => {
          if (!result.ok) throw new Error(result.error);
          return result.patch;
        }),
      readPromptPayload: (opts) => this.sessionFork.readPrompt(opts),
      discardCoreSession: (runId) => this.sessionRetention.discard(runId),
      createCandidate: (opts) => this.createCandidate(opts),
      terminateCandidate: (terminalId) => this.terminateCandidate(terminalId),
      createCandidateWorkspace: (root, baseStateId, comparisonId) => this.createCandidateWorkspace(project, root, baseStateId, comparisonId),
      onUpdate: (summary) => this.send("worldline:update", { projectId: project.id, summary }),
      onCandidateState: async (root, stateId) => {
        const workspace = await this.workspaceContaining(root);
        if (workspace) this.setWorkspaceState(workspace, stateId);
      },
      onRemoved: (comparisonId) => {
        this.cancelVerifyForComparison(comparisonId);
        this.removeCandidateWorkspaces(project, comparisonId);
        this.send("worldline:removed", { projectId: project.id, comparisonId });
      },
      // The fork preflight (WORLDLINES §4): repository, platform, disk.
      preflight: () =>
        worldlinePreflight({
          storePromise: project.storePromise,
          worldsRoot: this.worldsRoot,
          primaryRoot: this.primaryWorkspace(project)?.root ?? project.cwd ?? "",
        }),
      trustHashes: async () => this.computeTrustHashes(project),
      captureHead: (root, gitDir, parent) => worldlineCaptureHead(project.storePromise, root, gitDir, parent),
      capturePrimary: async () => {
        const primary = this.primaryWorkspace(project);
        const state = await worldlineCapturePrimary(project.storePromise, primary);
        if (state && primary) primary.lastStateCommit = state;
        return state;
      },
      restorePrimaryLineage: async (parentStateId) => {
        const primary = this.primaryWorkspace(project);
        const state = await worldlineCapturePrimary(project.storePromise, primary, parentStateId);
        if (!state || !primary) throw new Error("the saved source lineage is unavailable; work areas were retained");
        primary.lastStateCommit = state;
      },
      releaseState: async (stateId) => {
        await this.releaseStateIfUnused(stateId, undefined, undefined, project);
      },
      terminalBusy: (terminalId) => this.runtime.get(terminalId)?.busy === true,
      terminalLive: (terminalId) => this.runtime.has(terminalId),
      terminalVerifying: (terminalId) => this.verifyRuns.has(terminalId),
      workspaceAt: async (root) => {
        const ws = await this.workspaceContaining(root);
        return ws ? { id: ws.id, generation: ws.generation, lastStateCommit: ws.lastStateCommit } : null;
      },
      acquireWriteLease: (workspaceId, requester, timeoutMs) => this.acquireWriteLease(workspaceId, requester, timeoutMs),
      releaseWriteLease: (workspaceId, requester) => this.releaseWriteLease(workspaceId, requester),
      flushDirtyModels: (requester, workspaceId, timeoutMs) => this.flushDirtyModels(requester, workspaceId, timeoutMs),
      canonicalPath: (absPath) => this.canonicalPath(absPath),
      mineFiles: () => project.mineFiles,
      drainMineUpdates: () => project.mineCommit.catch(() => undefined),
      removePromptPayload: (eventsDir, fileName) => this.removePromptPayload(eventsDir, fileName),
      runSandboxedEvidence: (cand, command, timeoutMs, signal) => this.runSandboxedEvidence(cand, command, timeoutMs, signal),
      sourceFilesOf: (root) => this.sourceFilesOf(root),
      createEvidenceHome: () => this.evidenceHomes.create(),
      removeEvidenceHome: (path) => this.evidenceHomes.remove(path),
      detectTestFromState: (store, stateId) => detectTestFromState(store, stateId),
      benchmarkConfigFrom: (store, stateId) => benchmarkConfigFrom(store, stateId),
      onEvidenceUpdate: (summary) => this.send("worldline:evidence-update", { projectId: project.id, summary }),
      onPromotionApply: (relPaths) => {
        this.promotionPaths = relPaths ? new Set(relPaths) : null;
      },
      primarySessionDir: async (cwd) => {
        const path = await this.canonicalPath(this.userDataDir);
        const identity = await boundPromotionOpenDirectory({ path });
        const root = { path, dev: identity.dev, ino: identity.ino, capability: identity.capability };
        const projectDir = await this.coreProjectSessionDir(cwd);
        return ensureBoundRelativeDirectory(root, ["agent-sessions", basename(projectDir)], "primary session directory");
      },
      installPromoted: async (seed) => {
        const rendererTarget = this.captureRendererSendTarget();
        const inst = await this.createTerminal(
          seed.primaryRoot,
          await (async () => {
            if (seed.engine !== "core") throw new Error("core is the only engine");
            const parsed = parseSessionBundlePath(seed.installedSession);
            if (!parsed || resolve(parsed.projectDir) !== resolve(await this.coreProjectSessionDir(seed.primaryRoot))) {
              throw new Error("the promoted core session path is invalid");
            }
            return {
              type: "agent" as const,
              engine: "core" as const,
              workspaceId: seed.primaryWorkspaceId,
              resume: { sessionId: parsed.sessionId, sessionFile: parsed.sessionFile },
            };
          })(),
        );
        for (const path of seed.paths) {
          const abs = await this.canonicalPath(join(seed.primaryRoot, path.rel));
          const before = path.beforeExists ? await readFile(join(seed.beforeDir, path.rel)) : null;
          this.setBaseline(inst, abs, before === null ? null : before.toString("utf8"));
          if (path.kind === "delete") await this.recordDeleted(inst, abs, rendererTarget, false);
          else await this.recordModified(inst, abs, path.beforeExists ? "modified" : "created");
        }
        this.send("modified:list", { instanceId: inst.id, files: [...inst.modified.values()] }, rendererTarget);
        const changedList = seed.paths.map((path) => `- \`${path.rel}\``).join("\n");
        for (const other of this.runtime.values()) {
          if (other.id === inst.id || other.workspaceId !== seed.primaryWorkspaceId || other.type !== "agent") continue;
          try {
            await this.writeEventLeaf(
              other,
              `edits-${other.id}.md`,
              Buffer.from(`## Source changed by promotion (${seed.comparisonId}, candidate ${seed.label})\n\n${changedList}\n`),
              16 * 1024,
            );
          } catch {
            /* The context file is optional. */
          }
        }
        this.sendInstances(rendererTarget);
        this.send("promotion:opened", { terminalId: inst.id }, rendererTarget);
        return { terminalId: inst.id };
      },
    });
    })();
    this.worldlineInits.set(project.id, task);
    const forget = () => {
      if (this.worldlineInits.get(project.id) === task) this.worldlineInits.delete(project.id);
    };
    task.then(forget, forget);
    return task;
  }

  /** The events dir a terminal's bridge reads (candidates have their own). */
  private eventsDirOf(inst: AgentTerminalInstance): string {
    const owner = this.projectOfTerminal(inst.id);
    return owner?.worldlines?.eventsDirOf(inst.id) ?? this.eventsDir;
  }

  /** Resolve the native identity for a terminal's private events root. */
  private eventsBindingOf(inst: AgentTerminalInstance): PromotionFsIdentity | null {
    const owner = this.projectOfTerminal(inst.id);
    const candidate = owner?.worldlines?.eventsBindingOf(inst.id);
    if (candidate) return { dev: candidate.dev, ino: candidate.ino };
    return this.eventsDirBinding;
  }

  /** Write one terminal-private event leaf below its bound events root. */
  private async writeEventLeaf(inst: AgentTerminalInstance, name: string, content: Buffer, maxBytes: number): Promise<void> {
    const root = this.eventsBindingOf(inst);
    if (!root) throw new Error("terminal events directory is not bound");
    await writeBoundOwnedFile({
      root: this.eventsDirOf(inst),
      rootIdentity: root,
      components: [name],
      parentIdentity: root,
      content,
      mode: 0o600,
      maxBytes,
    });
  }

  /** Remove one terminal-private event leaf through its bound root. */
  private async removeEventLeaf(inst: AgentTerminalInstance, name: string): Promise<void> {
    const root = this.eventsBindingOf(inst);
    if (!root) return;
    await this.removeBoundEventLeaf(this.eventsDirOf(inst), root, name);
  }

  private async removeBoundEventLeaf(rootPath: string, root: PromotionFsIdentity, name: string, expectedIdentity?: PromotionFsIdentity): Promise<void> {
    try {
      const binding = await bindOwnedEntry(join(rootPath, name), root, expectedIdentity);
      await removeBoundOwnedEntry({ binding });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(`[main] retained terminal event ${name}: ${String(error)}`);
      }
    }
  }

  /** Core tabs attach a clipboard image as a pending host file. Shell
   *  tabs only paste text: a PNG cannot travel through the pty. */
  private async pasteTerminal(id: unknown): Promise<TerminalPasteResult> {
    const text = (): TerminalPasteResult => ({ ok: true, kind: "text", text: capUtf8(clipboard.readText(), MAX_CLIPBOARD_BYTES) });
    if (typeof id !== "string") return text();
    const captured = this.runtime.get(id);
    if (!captured || captured.type !== "agent") return text();
    const image = clipboard.readImage();
    if (image.isEmpty()) return text();
    let png: Buffer;
    try {
      png = Buffer.from(image.toPNG());
    } catch {
      return { ok: false, error: "image is empty" };
    }
    if (png.length === 0) return { ok: false, error: "image is empty" };
    if (png.length > MAX_CLIPBOARD_BYTES) return { ok: false, error: "image is too large" };
    if (this.runtime.get(id) !== captured) return { ok: false, error: "terminal closed" };
    const attached = await appendPendingImages(
      this.eventsDirOf(captured),
      captured.id,
      [{ bytes: png, mediaType: "image/png", id: randomUUID() }],
      { canCommit: () => this.runtime.get(id) === captured },
    );
    if (!attached.ok) return { ok: false, error: attached.error };
    return { ok: true, kind: "image", count: attached.count, queued: captured.busy };
  }

  private async dropTerminalFiles(event: Electron.IpcMainInvokeEvent, id: unknown, raw: unknown): Promise<TerminalPasteResult> {
    if (!isAuthorizedDropSender(event, this.win)) return { ok: false, error: "unauthorized" };
    if (typeof id !== "string" || !/^term-\d+$/.test(id)) return { ok: false, error: "terminal closed" };
    const captured = this.runtime.get(id);
    if (!captured) return { ok: false, error: "terminal closed" };
    const normalized = normalizeDroppedPaths(raw);
    if (!normalized.ok) return normalized;
    if (captured.type === "agent") {
      const { images: imagePaths, others } = partitionDroppedPaths(normalized.paths);
      if (others.length > 0) {
        const exists = await validatePathDropTargets(others);
        if (!exists.ok) return exists;
      }
      let attached: { count: number } | null = null;
      let overflow: string[] = imagePaths;
      if (imagePaths.length > 0) {
        const eventsDir = this.eventsDirOf(captured);
        const state = await pendingImageState(eventsDir, captured.id);
        if (state.ok) {
          const remaining = Math.max(0, MAX_PENDING_IMAGES - state.count);
          const split = splitImageDropBudget(imagePaths, remaining);
          overflow = split.overflow;
          if (split.toRead.length > 0) {
            const images = await readDroppedImages(split.toRead, remaining);
            if (images.ok) {
              if (this.runtime.get(id) !== captured) return { ok: false, error: "terminal closed" };
              const queued = await appendPendingImages(eventsDir, captured.id, images.images, {
                canCommit: () => this.runtime.get(id) === captured,
              });
              if (queued.ok) attached = queued;
              else overflow = imagePaths;
            } else overflow = imagePaths;
          }
        }
      }
      if (this.runtime.get(id) !== captured) return { ok: false, error: "terminal closed" };
      let extra = attached ? overflow : imagePaths;
      if (extra.length > 0) {
        const exists = await validatePathDropTargets(extra);
        if (!exists.ok) {
          if (!attached && others.length === 0) return exists;
          extra = [];
        }
      }
      const pathTargets = [...others, ...extra];
      const text = pathTargets.length > 0
        ? await formatAgentDropText(pathTargets, captured.cwd, process.platform)
        : null;
      if (text && !text.ok && !attached) return text;
      if (attached) {
        return {
          ok: true,
          kind: "image",
          count: attached.count,
          queued: captured.busy,
          ...(text?.ok ? { text: text.text } : {}),
        };
      }
      if (text?.ok) return { ok: true, kind: "text", text: text.text };
      return { ok: false, error: "no files" };
    }
    const exists = await validatePathDropTargets(normalized.paths);
    if (!exists.ok) return exists;
    const quoted = quotePosixPaths(normalized.paths, process.platform);
    if (!quoted.ok) return quoted;
    if (this.runtime.get(id) !== captured) return { ok: false, error: "terminal closed" };
    return { ok: true, kind: "text", text: quoted.text };
  }

  private async safeEventsFile(dir: string, name: string): Promise<string | null> {
    if (!name || name.includes("/") || name.includes("\\")) return null;
    try {
      const [canonicalDir, canonicalFile] = await Promise.all([fsRealpath(dir), fsRealpath(join(dir, name))]);
      const rel = relative(canonicalDir, canonicalFile);
      return rel && !rel.startsWith("..") && !isAbsolute(rel) ? canonicalFile : null;
    } catch {
      return null;
    }
  }

  /** Create a candidate terminal inside its sandbox. */
  private async createCandidate(opts: {
    root: string;
    workspaceId: string;
    engine?: "core";
    launch: { cmd: string; args: string[]; env: Record<string, string | undefined> };
    beforeSpawn?: (terminalId: string) => void;
    signal?: AbortSignal;
    spawnGuard?: () => void;
  }): Promise<{ terminalId: string; pid: number }> {
    const eventsDir = opts.launch.env.TERMINA_EVENTS_DIR;
    // Allocate the id and arm the candidate-owned tailer before constructing
    // the PTY.  Core can emit session_ready from its startup handler
    // synchronously with process creation; installing the cursor after the
    // spawn would make watch() treat that record as old history and drop the
    // readiness transition.
    const terminalId = this.allocateTerminalId();
    if (!eventsDir) throw new Error("candidate events directory is missing");
    const tailer = this.runtime.startCandidateSidecar(terminalId, eventsDir);
    const sidecarGeneration = this.runtime.sidecarWatchGeneration(terminalId);
    tailer.onEvent = (id, event) => this.enqueueSidecarEvent(id, event);
    this.bindSidecarHold(tailer);
    try {
      // The durable `await this.runtime.watchCandidateReady(terminalId)`
      // boundary is cancellation-raced so teardown cannot leave a waiter behind.
      if (!(await awaitAbortable(this.runtime.watchCandidateReady(terminalId), opts.signal))) {
        throw new Error("candidate sidecar tailer could not establish a durable startup cursor");
      }
      if (opts.signal?.aborted) throw new Error("candidate startup was cancelled");
      // Worldline routing is installed while the sidecar cursor is durable and
      // before createTerminal can spawn a child. This is the final admission
      // boundary for an immediate session_ready.
      opts.beforeSpawn?.(terminalId);
      if (opts.signal?.aborted) throw new Error("candidate startup was cancelled");
      const inst = await this.createTerminal(opts.root, {
        type: "agent",
        engine: opts.engine,
        workspaceId: opts.workspaceId,
        launch: opts.launch,
        id: terminalId,
        sidecarTailer: tailer,
        skipSidecarWatch: true,
        spawnGuard: () => {
          if (opts.signal?.aborted) throw new Error("candidate startup was cancelled");
          opts.spawnGuard?.();
        },
      });
      if (opts.signal?.aborted) {
        this.terminateCandidate(inst.id);
        throw new Error("candidate startup was cancelled");
      }
      return { terminalId: inst.id, pid: inst.pty.pid };
    } catch (error) {
      this.runtime.stopSidecar(terminalId, sidecarGeneration);
      throw error;
    }
  }

  /** A candidate workspace has its own source tree and watcher, and records
   *  in the project's shared snapshot store. The lineage base seeds its
   *  moment-capture chain (nested worldlines keep the root promotion base). */
  private createCandidateWorkspace(project: ProjectState, root: string, baseStateId: string | null, comparisonId: string): string {
    const ws = this.createWorkspace(project, root, false);
    ws.comparisonId = comparisonId;
    ws.lastStateCommit = baseStateId;
    return ws.id;
  }

  /** Remove candidate workspaces after one comparison is torn down. */
  private removeCandidateWorkspaces(project: ProjectState, comparisonId: string): void {
    for (const [id, ws] of [...project.workspaces]) {
      if (ws.primary || ws.comparisonId !== comparisonId) continue;
      const stateId = ws.lastStateCommit;
      ws.watcher?.stop();
      this.editorDraftSession.forgetWorkspace({ projectId: project.id, workspaceId: id });
      project.workspaces.delete(id);
      this.workspaceOwners.delete(id);
      project.terminalIds.forEach((tid) => {
        const inst = this.runtime.get(tid);
        if (inst && inst.workspaceId === id) project.terminalIds.delete(tid);
      });
      this.userEditsByWorkspace.delete(id);
      if (stateId) void this.releaseStateIfUnused(stateId, undefined, undefined, project);
    }
  }

  /**
   * Join an already-held write lease for the duration of one privileged
   * write (flush-save): bumps the depth only when requesterId is the
   * current holder, synchronously, so a holder that released between
   * admission and replacement cannot authorize the write. Pair with
   * releaseWriteLease. Never waits, and never acquires an idle workspace.
   */
  private joinWriteLease(wsId: string, requesterId: string): boolean {
    const ws = this.workspaceById(wsId);
    if (!ws || ws.writerId !== requesterId) return false;
    ws.leaseDepth = (ws.leaseDepth ?? 0) + 1;
    return true;
  }

  /** Release a workspace write lease. Only the holder can release it. */
  private releaseWriteLease(wsId: string, requesterId: string): void {
    const ws = this.workspaceById(wsId);
    if (!ws || ws.writerId !== requesterId) return;
    ws.leaseDepth = Math.max(0, (ws.leaseDepth ?? 1) - 1);
    if (ws.leaseDepth === 0) {
      ws.writerId = null;
      this.grantLeaseWaiter(ws);
      // Moment capture bails while another writer holds the tree. Kick once
      // the tree is free so drained-not-yet-captured dots are not stranded.
      // The moment writer itself must not kick: a failed incremental restores
      // its batch and a self-kick would tight-loop on a wedged store.
      if (!requesterId.startsWith("moment:")) this.kickWorkspaceMomentCapture(ws);
    }
  }

  /** Grant a freed lease to the head of its FIFO waiter queue, if any. */
  private grantLeaseWaiter(ws: WorkspaceState): void {
    const queue = this.leaseWaiters.get(ws.id);
    if (!queue) return;
    while (queue.length > 0) {
      const head = queue.shift()!;
      if (head.settled) continue;
      head.settled = true;
      clearTimeout(head.timer);
      ws.writerId = head.requesterId;
      ws.leaseDepth = 1;
      head.resolve({ ok: true, generation: ws.generation });
      break;
    }
    if (queue.length === 0) this.leaseWaiters.delete(ws.id);
  }

  /** Schedule one capture if any terminal on this tree still has dots or hints. */
  private kickWorkspaceMomentCapture(ws: WorkspaceState): void {
    if (this.disposed) return;
    if (this.projectIsSwitching(this.projectOfWorkspace(ws.id)?.id)) return;
    for (const member of this.terminalsOnWorkspace(ws)) {
      if (!member.currentRun) continue;
      if (member.momentDots.length === 0 && member.pendingHints.size === 0) continue;
      this.scheduleMomentCapture(member);
      return;
    }
  }

  /**
   * Acquire the workspace write lease, waiting up to `timeoutMs` when
   * another writer holds it. Waiters queue FIFO per workspace, so no waiter
   * can starve behind repeated polling winners; the holder itself
   * re-acquires without queueing and can never self-deadlock. Serializing
   * keeps concurrent captures and run starts from corrupting each other.
   */
  private sourceWorkspaceWriter(root: string, except?: WorkspaceState): WorkspaceState | null {
    for (const project of this.projects.values()) {
      for (const other of project.workspaces.values()) {
        if (other !== except && other.writerId !== null && sourceTreesOverlap(root, other.canonicalRoot)) return other;
      }
    }
    return null;
  }

  private async acquireWriteLease(wsId: string, requesterId: string, timeoutMs = 5000): Promise<{ ok: boolean; generation: number; error?: string }> {
    const ws = this.workspaceById(wsId);
    if (!ws) return { ok: false, generation: 0, error: "workspace not found" };
    const overlap = this.sourceWorkspaceWriter(ws.canonicalRoot, ws);
    if (overlap) return { ok: false, generation: ws.generation, error: `Source files overlap with another file operation in ${overlap.root}. Try again after it finishes.` };
    // Re-entrant fast path: the holder never queues behind itself.
    if (ws.writerId === requesterId) {
      ws.leaseDepth = (ws.leaseDepth ?? 0) + 1;
      return { ok: true, generation: ws.generation };
    }
    if (ws.writerId === null && (this.leaseWaiters.get(wsId)?.length ?? 0) === 0) {
      ws.writerId = requesterId;
      ws.leaseDepth = 1;
      return { ok: true, generation: ws.generation };
    }
    // Held (or defensively queued): take a FIFO place. The timer resolves
    // the wait, never the lease itself: a freed lease always grants to its
    // head waiter through releaseWriteLease.
    return new Promise<{ ok: boolean; generation: number; error?: string }>((resolve) => {
      const queue = this.leaseWaiters.get(wsId) ?? [];
      this.leaseWaiters.set(wsId, queue);
      const waiter: LeaseWaiter = {
        requesterId,
        settled: false,
        timer: setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          const pending = this.leaseWaiters.get(wsId);
          if (pending) {
            const index = pending.indexOf(waiter);
            if (index >= 0) pending.splice(index, 1);
            if (pending.length === 0) this.leaseWaiters.delete(wsId);
          }
          const current = this.workspaceById(wsId);
          if (!current) {
            resolve({ ok: false, generation: 0, error: "workspace not found" });
            return;
          }
          resolve({ ok: false, generation: current.generation, error: `another writer holds the lease: ${current.writerId}` });
        }, timeoutMs),
        resolve,
      };
      queue.push(waiter);
    });
  }

  /** The workspace whose root contains the path, or null. */
  private async workspaceContaining(absPath: string): Promise<WorkspaceState | null> {
    return this.workspaceContainingCanonical(await this.canonicalPath(absPath));
  }

  /** Find a workspace for a path that is already canonical. */
  private async workspaceContainingCanonical(path: string): Promise<WorkspaceState | null> {
    let match: { workspace: WorkspaceState; rootLength: number } | null = null;
    for (const project of this.projects.values()) {
      for (const ws of project.workspaces.values()) {
        const root = await this.canonicalPath(ws.root);
        if (project.workspaces.get(ws.id) !== ws || this.workspaceOwners.get(ws.id) !== project.id) continue;
        const rel = relative(root, path);
        if ((rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) && (!match || root.length > match.rootLength)) {
          match = { workspace: ws, rootLength: root.length };
        }
      }
    }
    return match?.workspace ?? null;
  }

  /** Resolve a renderer-provided owner to the live project/workspace pair. */
  private projectWorkspace(owner: unknown): { project: ProjectState; workspace: WorkspaceState } | null {
    if (!owner || typeof owner !== "object" || Array.isArray(owner)) return null;
    const value = owner as Partial<ProjectWorkspaceRef>;
    if (typeof value.projectId !== "string" || typeof value.workspaceId !== "string") return null;
    const project = this.projects.get(value.projectId);
    if (!project || this.workspaceOwners.get(value.workspaceId) !== project.id) return null;
    const workspace = project.workspaces.get(value.workspaceId);
    return workspace ? { project, workspace } : null;
  }

  private async managedPath(absPath: string, workspaceId: string, primaryOnly = false): Promise<{ path: string; workspace: WorkspaceState } | null> {
    if (await this.hasDanglingSymlink(absPath)) return null;
    const path = await this.canonicalPath(absPath);
    const workspace = this.workspaceById(workspaceId);
    if (!workspace || (primaryOnly && !workspace.primary)) return null;
    const root = await this.canonicalPath(workspace.root);
    const rel = relative(root, path);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
    return { path, workspace };
  }

  private async hasDanglingSymlink(path: string): Promise<boolean> {
    let current = resolve(path);
    while (true) {
      try {
        if ((await lstat(current)).isSymbolicLink()) {
          try {
            await fsRealpath(current);
          } catch {
            return true;
          }
        }
      } catch {
        // The missing path itself is safe. Check its parent for a link.
      }
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }

  /**
   * Error text when a write lease blocks user file operations in a
   * workspace. A held lease means a capture or promotion is in progress.
   * The run-start preflight (Phase 2) acquires the lease; the renderer
   * never acquires it directly.
   */
  private assertWorkspaceWritable(wsId: string): string | null {
    const ws = this.workspaceById(wsId);
    if (ws && ws.writerId !== null) return `the workspace is busy (${ws.writerId} holds the write lease)`;
    return null;
  }

  /** The root directory used by terminals that have no explicit cwd. */
  private terminalCwd(): string {
    return this.primaryWorkspace()?.root ?? homedir();
  }

  // ------------------------------------------------- promotion (WORLDLINES §6.10) ----

  /** The project that owns a comparison, or null. */
  private projectOfComparison(comparisonId: string): ProjectState | null {
    for (const project of this.projects.values()) {
      if (project.worldlines?.promotionTarget(comparisonId, "A") || project.worldlines?.evidenceTarget(comparisonId, "A")) {
        return project;
      }
    }
    return null;
  }

  // ------------------------------------------------- evidence (WORLDLINES §6.8) ----

  /** Create one evidence profile below the comparison's bound profiles root. */
  private async createBoundEvidenceProfile(cand: {
    root: string;
    profilePath: string;
    profileBinding?: PromotionFsIdentity;
    profileLeaf?: BoundPromotionExpectedLeaf;
  }): Promise<{ path: string; parentIdentity: PromotionFsIdentity }> {
    const parentIdentity = cand.profileBinding;
    if (!parentIdentity || !cand.profileLeaf) throw new Error("candidate evidence profile is not bound");
    const base = await boundPromotionReadFile({
      root: dirname(cand.profilePath),
      rootIdentity: parentIdentity,
      components: [basename(cand.profilePath)],
      parentIdentity,
      expectedIdentity: cand.profileLeaf.identity,
      maxBytes: 2 * 1024 * 1024,
    });
    const generated = evidenceProfileContent(cand, base.content.toString("utf8"));
    await writeBoundOwnedFile({
      root: dirname(generated.path),
      rootIdentity: parentIdentity,
      components: [basename(generated.path)],
      parentIdentity,
      content: Buffer.from(generated.content),
      mode: 0o600,
      maxBytes: 2 * 1024 * 1024,
    });
    return { path: generated.path, parentIdentity };
  }

  /** Remove one generated evidence profile through its bound parent. */
  private async removeBoundEvidenceProfile(path: string, parentIdentity: PromotionFsIdentity): Promise<void> {
    try {
      const binding = await bindOwnedEntry(path, parentIdentity);
      await removeBoundOwnedEntry({ binding });
    } catch (error) {
      // A failed identity proof is retained for the owner/restart cleanup;
      // pathname `rm` would risk deleting a replacement profile.
      console.warn(`[main] evidence profile cleanup retained ${path}: ${String(error)}`);
    }
  }

  /** One sandboxed command run with bounded combined stdout and stderr. */
  private async runSandboxedEvidence(
    cand: { root: string; profilePath: string; homeDir: string; tmpDir: string; profileBinding?: PromotionFsIdentity; profileLeaf?: BoundPromotionExpectedLeaf },
    command: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ code: number; stdout: string; timedOut: boolean }> {
    const shells = await detectShells();
    const shell = shells[0] ?? { path: "/bin/zsh", name: "zsh" };
    if (signal?.aborted) return { code: -1, stdout: "evidence worker cancelled", timedOut: false };
    const generatedProfile = await this.createBoundEvidenceProfile(cand);
    const profileBinding = generatedProfile.parentIdentity;
    const profilePath = generatedProfile.path;
    const cleanupProfile = async (): Promise<void> => {
      await this.removeBoundEvidenceProfile(profilePath, profileBinding);
    };
    if (signal?.aborted) {
      await cleanupProfile();
      return { code: -1, stdout: "evidence worker cancelled", timedOut: false };
    }
    return new Promise((resolvePromise) => {
      // Evidence workers run fully offline under the same deny-list profile
      // with the resource limits applied by the wrapper (WORLDLINES §6.8).
      let child: ReturnType<typeof spawn>;
      try {
        const launch = candidateSandboxLaunch(profilePath, [shell.path, "-c", command.map(quoteShellArg).join(" ")]);
        child = spawn(launch.cmd, launch.args, {
          cwd: cand.root,
          env: { ...candidateEnv(null), HOME: cand.homeDir, TMPDIR: cand.tmpDir },
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
        });
      } catch (error) {
        void cleanupProfile().then(() => resolvePromise({ code: -1, stdout: error instanceof Error ? error.message : String(error), timedOut: false }));
        return;
      }
      let stdout = "";
      let timedOut = false;
      let childEnded = false;
      let childCode = -1;
      let cleanupPromise: Promise<boolean> | null = null;
      let cleanupSettled = false;
      let cleanupWaitAttached = false;
      let cancellationRequested = false;
      const appendOutput = (d: Buffer): void => {
        if (stdout.length >= MAX_VERIFY_OUTPUT) return;
        stdout += d.toString("utf8").slice(0, MAX_VERIFY_OUTPUT - stdout.length);
      };
      child.stdout?.on("data", appendOutput);
      child.stderr?.on("data", appendOutput);
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const finish = (result: { code: number; stdout: string; timedOut: boolean }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", requestCancellation);
        void cleanupProfile().then(() => resolvePromise(result));
      };
      const maybeFinish = (): void => {
        if (settled || (!childEnded && !timedOut && !cancellationRequested)) return;
        if (!cleanupPromise) cleanupPromise = terminateSandboxProcessGroup(child, cancellationRequested || !timedOut ? "SIGTERM" : "SIGKILL");
        if (!cleanupWaitAttached) {
          cleanupWaitAttached = true;
          void cleanupPromise.then(
            () => {
              cleanupSettled = true;
              maybeFinish();
            },
            () => {
              cleanupSettled = true;
              maybeFinish();
            },
          );
        }
        if (!cleanupSettled) return;
        finish({ code: cancellationRequested ? -1 : childCode, stdout, timedOut });
      };
      const requestCancellation = (): void => {
        if (settled) return;
        cancellationRequested = true;
        maybeFinish();
      };
      timer = setTimeout(() => {
        timedOut = true;
        maybeFinish();
      }, timeoutMs);
      signal?.addEventListener("abort", requestCancellation, { once: true });
      if (signal?.aborted) requestCancellation();
      child.on("error", (err) => {
        appendOutput(Buffer.from(String(err.message)));
        childEnded = true;
        childCode = -1;
        maybeFinish();
      });
      child.on("close", (code) => {
        childEnded = true;
        childCode = code ?? -1;
        maybeFinish();
      });
    });
  }

  /** Read bounded tracked source files for package checks. */
  private async sourceFilesOf(root: string): Promise<Array<{ relPath: string; content: string }>> {
    const out: Array<{ relPath: string; content: string }> = [];
    try {
      const canonicalRoot = await fsRealpath(root);
      const tracked = await gitTrackedFiles(root);
      let bytes = 0;
      for (const rel of tracked) {
        if (!rel || out.length >= 2000 || bytes >= 8 * 1024 * 1024) continue;
        try {
          const path = await fsRealpath(join(root, rel));
          const canonicalRel = relative(canonicalRoot, path);
          if (!canonicalRel || canonicalRel.startsWith("..") || isAbsolute(canonicalRel)) continue;
          const info = await stat(path);
          if (!info.isFile() || bytes + info.size > 8 * 1024 * 1024) continue;
          const content = await readFile(path, "utf8");
          bytes += Buffer.byteLength(content, "utf8");
          out.push({ relPath: rel, content });
        } catch {
          /* The file can disappear while evidence reads it. */
        }
      }
    } catch {
      /* The candidate can stop during evidence. */
    }
    return out;
  }

  private markCandidateEvidenceStale(comparisonId: string | undefined): void {
    if (!comparisonId) return;
    this.projectOfComparison(comparisonId)?.worldlines?.markEvidenceStale(comparisonId);
  }

  private stateIsReferenced(stateId: string, ignoredTerminalId?: string, ignoredSeq?: number): boolean {
    for (const pending of this.pendingPreflights.values()) {
      if (pending.startState?.commit === stateId) return true;
    }
    for (const project of this.projects.values()) {
      for (const workspace of project.workspaces.values()) {
        if (workspace.lastStateCommit === stateId) return true;
      }
      for (const summary of project.worldlines?.list() ?? []) {
        if (summary.comparisonBaseStateId === stateId || summary.promotionBaseStateId === stateId || summary.headStateId === stateId) return true;
      }
      if (project.worldlines?.holdsEvidenceState(stateId)) return true;
      if (project.worldlines?.holdsRunState(stateId)) return true;
    }
    for (const inst of this.runtime.values()) {
      const terminalId = inst.id;
      if (terminalId === ignoredTerminalId) {
        if (inst.timeline.some((event) => event.stateId === stateId && event.seq !== ignoredSeq)) return true;
        continue;
      }
      if (inst.timeline.some((event) => event.stateId === stateId)) return true;
    }
    return false;
  }

  private async releaseStateIfUnused(
    stateId: string,
    ignoredTerminalId: string | undefined,
    ignoredSeq: number | undefined,
    owner: ProjectState | null,
  ): Promise<void> {
    if (this.stateIsReferenced(stateId, ignoredTerminalId, ignoredSeq)) return;
    // The unref targets the owning project's store only: states are captured
    // per project, so fanning out to every store is wasteful and risks
    // touching an unrelated project's identically-named state. The reference
    // check above stays global (conservative); only the unref is scoped.
    // A null owner (terminal without a project) keeps the fan-out fallback
    // so the state is still released everywhere it could live.
    const stores = owner ? [owner] : [...this.projects.values()];
    for (const project of stores) {
      const store = await project.storePromise;
      if (store) await store.unref(stateId).catch(() => undefined);
    }
  }

  private setWorkspaceState(ws: WorkspaceState, stateId: string | null): void {
    const previous = ws.lastStateCommit;
    ws.lastStateCommit = stateId;
    if (previous && previous !== stateId) {
      void this.releaseStateIfUnused(previous, undefined, undefined, this.projectOfWorkspace(ws.id));
    }
  }

  private allocateTerminalId(): string {
    return this.runtime.allocateId();
  }

  private noteTerminalId(id: string): void {
    this.runtime.noteId(id);
  }

  private coreSessionRoot(): string {
    return join(this.userDataDir, "agent-sessions");
  }

  private async coreProjectSessionDir(cwd: string): Promise<string> {
    const [root, project] = await Promise.all([this.canonicalPath(this.coreSessionRoot()), this.canonicalPath(cwd)]);
    return join(root, await this.projectKeys.keyFor(project));
  }

  private async coreSessionFile(sessionId: string, cwd: string): Promise<string> {
    return bundleSessionFile(await this.coreProjectSessionDir(cwd), sessionId);
  }

  /** Shell tabs reopen where `cd` left them. A missing directory falls back to the project root. */
  private async shellRestoreCwd(rec: TerminalRosterEntry, projectCwd: string): Promise<string> {
    if (rec.type !== "shell" || !rec.cwd) return projectCwd;
    try {
      if ((await stat(rec.cwd)).isDirectory()) return rec.cwd;
    } catch {
      /* The directory was removed or unmounted. */
    }
    return projectCwd;
  }

  /** Copy each live shell's process directory onto the instance before the roster is written. */
  private async refreshShellDirectories(): Promise<void> {
    await Promise.all([...this.runtime.values()].map(async (inst) => {
      if (inst.type !== "shell" || inst.closed || !inst.persist) return;
      const cwd = await processCwd(inst.pty.pid);
      if (!cwd) return;
      try {
        if ((await stat(cwd)).isDirectory()) inst.cwd = cwd;
      } catch {
        /* The process directory disappeared between the read and the stat. */
      }
    }));
  }

  private saveTerminalRoster(project: ProjectState): void {
    const live: RosterTerminal[] = [];
    for (const id of project.terminalIds) {
      const inst = this.runtime.get(id);
      if (!inst?.persist || inst.closed) continue;
      live.push(inst);
    }
    this.runtime.saveRoster(
      rosterFilePath(this.userDataDir, project.sessionKey),
      live,
      project.unrestoredTerminals,
    );
  }

  private sessionFileInUse(path: string | null | undefined): boolean {
    if (!path) return false;
    for (const inst of this.runtime.values()) {
      if (inst.sessionFile && sameUserPath(inst.sessionFile, path)) return true;
    }
    return this.subagents.sessionFileInUse(path);
  }

  /** Delete an empty agent-core bundle. Keep a bundle with content so
   *  Session Search can read it after the tab closes. */
  private async discardCoreSession(inst: AgentTerminalInstance): Promise<void> {
    if (!inst.sessionFile) return;
    if (!pathInside(this.coreSessionRoot(), inst.sessionFile)) return;
    // Empty core bundles are reclaimed by the worker's native descriptor/
    // provenance-bound owner.
    const result = await this.sessionFork.discardEmptyCoreSession(inst.sessionFile);
    if (!result.ok) throw new Error(result.error);
  }

  /**
   * Reclaim unused empty bundles under one project session dir through the
   * native bound owner. Closed tabs, quit, and subagent children otherwise
   * leave 0-byte `core-*` trees that block new sessions at 128.
   */
  private async reclaimUnusedEmptyCoreSessions(projectDir: string): Promise<void> {
    let names: string[];
    try {
      names = await readdir(projectDir);
    } catch {
      return;
    }
    let reclaimed = 0;
    for (const name of names) {
      if (reclaimed >= MAX_RETAINED_EMPTY_SESSION_BUNDLES) break;
      if (!isCoreSessionId(name)) continue;
      const sessionFile = bundleSessionFile(projectDir, name);
      if (this.sessionFileInUse(sessionFile)) continue;
      try {
        const result = await this.sessionFork.discardEmptyCoreSession(sessionFile);
        if (!result.ok) {
          console.warn(`[main] could not reclaim empty core session ${name}: ${result.error}`);
          continue;
        }
        if (result.removed) reclaimed += 1;
      } catch (error) {
        console.warn(`[main] could not reclaim empty core session ${name}: ${(error as Error).message}`);
      }
    }
  }

  private async restoreProjectTerminals(project: ProjectState): Promise<void> {
    const loaded = await this.runtime.loadRoster(rosterFilePath(this.userDataDir, project.sessionKey));
    if (loaded.setAside) void this.noteRosterRestoreProblem(project, [], [], { setAside: loaded.setAside });
    if (loaded.entries.length === 0) {
      // Only a genuinely new project gets a default terminal. An existing
      // empty roster is the durable result of closing the project's last tab.
      if (!loaded.exists) {
        try {
          await this.createUserTerminal({
            projectId: project.id,
            workspaceId: this.primaryWorkspace(project)?.id,
          }, true);
        } catch {
          /* The agent can be unavailable while the folder still opens. */
        }
      }
      return;
    }
    const unrestored: TerminalRosterEntry[] = [];
    const reasons: string[] = [];
    // Waiting on worldlines is not a broken tab: the notice never offers to discard these.
    const held: TerminalRosterEntry[] = [];
    const spawned: { rec: TerminalRosterEntry; id: string }[] = [];
    for (const rec of loaded.entries) {
      this.noteTerminalId(rec.id);
      try {
        const inst = rec.type === "agent" ? await this.createUserTerminal({
          id: rec.id, type: "agent", engine: "core", projectId: project.id,
          workspaceId: this.primaryWorkspace(project)?.id, persist: true, skipRosterSave: true,
          resume: { sessionId: rec.sessionId ?? null, sessionFile: rec.sessionFile ?? null }, model: rec.model ?? null,
        }, true) : await this.createTerminal(await this.shellRestoreCwd(rec, project.cwd), {
          id: rec.id,
          type: rec.type,
          engine: "core",
          shell: rec.shell,
          cli: rec.cli,
          cliSession: rec.cliSession,
          projectId: project.id,
          workspaceId: this.primaryWorkspace(project)?.id,
          persist: true,
          skipRosterSave: true,
          resume: { sessionId: rec.sessionId ?? null, sessionFile: null },
          model: rec.model ?? null,
        });
        // Handoff: restore the board and the last verdict. Worker assignments
        // never survive — dispatched tasks return to pending without claims.
        if (rec.type === "agent") {
          if (rec.plan && rec.plan.length > 0) {
            inst.plan = rec.plan.map((t) => {
              const model = parsePlanModelMarker(t.text);
              return {
                text: t.text,
                paths: t.paths,
                state: t.state === "done" ? "done" : "pending",
                ...(t.dispatchResult ? { dispatchResult: t.dispatchResult } : {}),
                ...(t.candidate ? { candidate: { ...t.candidate } } : {}),
                ...(t.source ? { source: { ...t.source } } : {}),
                ...(model ? { model } : {}),
              };
            });
            this.sendPlan(inst);
          }
          if (rec.verify) {
            inst.verify = invalidateVerify(rec.verify, "Previous session result has not been revalidated");
            inst.verifyOutput = rec.verifyOutput ?? null;
            this.writeVerifyContext(inst);
          }
        }
        spawned.push({ rec, id: inst.id });
      } catch (err) {
        unrestored.push(rec);
        reasons.push((err as Error).message);
        if (err instanceof WorldlinesUnavailableError) held.push(rec);
        console.warn(`[main] could not restore terminal ${rec.id}: ${(err as Error).message}`);
      }
    }
    for (const item of spawned) {
      const live = this.runtime.get(item.id);
      const migrated = project.worldlines?.candidateContextOf(item.id)?.sourceRunId === null;
      if (!live?.persist && !migrated) unrestored.push(item.rec);
    }
    // A non-empty roster is authoritative. Do not replace failed restores
    // with a fresh core tab: retaining both would make the old tab appear as
    // a phantom if it becomes launchable on a later restart.
    project.unrestoredTerminals = unrestored;
    this.saveTerminalRoster(project);
    if (reasons.length > 0) void this.noteRosterRestoreProblem(project, unrestored, reasons, { held });
  }

  /**
   * Tell the user which saved tabs did not come back. Failed tabs have no
   * pane, so this notice is the only place to discard them; keeping them
   * retries on the next launch. `held` tabs are always kept.
   */
  private async noteRosterRestoreProblem(
    project: ProjectState,
    entries: TerminalRosterEntry[],
    reasons: string[],
    notice: { setAside?: string; held?: TerminalRosterEntry[] } = {},
  ): Promise<void> {
    if (this.disposed) return;
    const { setAside, held = [] } = notice;
    const kept = entries.filter((entry) => project.unrestoredTerminals.includes(entry));
    const discardable = kept.filter((entry) => !held.includes(entry));
    const detail = setAside
      ? `The saved terminal list for ${project.cwd} was damaged. A copy was kept at:\n${setAside}`
      : `${kept.length} saved tab${kept.length === 1 ? "" : "s"} in ${project.cwd} could not reopen:\n`
        + [...new Set(reasons)].slice(0, 5).map((reason) => `• ${reason}`).join("\n");
    const options: MessageBoxOptions = setAside || discardable.length === 0
      ? { type: "warning", message: "Some terminals could not be restored",
        detail: setAside ? detail : `${detail}\n\nThey will try again on the next launch.` }
      : {
        type: "warning",
        message: "Some terminals could not be restored",
        detail: `${detail}\n\nKeep them to try again on the next launch.`
          + (held.length > 0 ? ` Tabs waiting for worldlines are always kept.` : ""),
        buttons: ["Keep for Next Launch", "Discard"],
        defaultId: 0,
        cancelId: 0,
      };
    try {
      const win = this.win;
      this.revealWindowForSheet();
      const result = await (win && !win.isDestroyed() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
      if (!options.buttons || result.response !== 1 || this.projects.get(project.id) !== project) return;
      if (this.projectIsSwitching(project.id)) return;
      project.unrestoredTerminals = project.unrestoredTerminals.filter((entry) => !discardable.includes(entry));
      this.saveTerminalRoster(project);
    } catch (error) {
      console.warn(`[main] could not show the restore notice: ${(error as Error).message}`);
    }
  }

  /** Provider-qualified model of a core tab, for TERMINA_CORE_* env. */
  private copiedCoreModel(fromTerminalId: string | undefined): string | null {
    if (!fromTerminalId) return null;
    const source = this.runtime.get(fromTerminalId);
    if (!source || source.type !== "agent") return null;
    const model = source.model ?? source.currentRun?.model ?? null;
    return typeof model === "string" && model.includes("/") ? model : null;
  }

  /** Provider-qualified model id that is safe to pass as --model. */
  private usableAgentModel(model: string | null | undefined): string | null {
    if (typeof model !== "string") return null;
    const next = model.trim();
    if (next.length < 3 || next.length > MAX_AGENT_MODEL_CHARS) return null;
    if (!next.includes("/")) return null;
    if (/[\x00-\x1f]/.test(next)) return null;
    return next;
  }

  private usableAgentThinking(level: string | null | undefined): string | null {
    if (typeof level !== "string") return null;
    const next = level.trim().toLowerCase();
    return AGENT_THINKING_LEVELS.has(next) ? next : null;
  }

  private usableAgentUsage(usage: string | null | undefined): string | null {
    if (typeof usage !== "string") return null;
    const next = usage.trim();
    if (next.length < 1 || next.length > MAX_AGENT_USAGE_CHARS) return null;
    if (/[\x00-\x1f]/.test(next)) return null;
    return next;
  }

  private usableAgentPermission(mode: string | null | undefined): AgentPermissionMode | null {
    if (typeof mode !== "string") return null;
    const next = mode.trim().toLowerCase();
    return AGENT_PERMISSION_MODES.has(next) ? next as AgentPermissionMode : null;
  }

  private applyAgentSettings(
    inst: AgentTerminalInstance,
    model: string | null | undefined,
    thinkingLevel: string | null | undefined,
    usage?: string | null | undefined,
    expected?: PtyRendererSendTarget | null,
    permissions?: string | null | undefined,
  ): void {
    let changed = false;
    const nextModel = this.usableAgentModel(model);
    const modelChanged = Boolean(nextModel && nextModel !== inst.model);
    if (nextModel) {
      if (nextModel !== inst.model) {
        inst.model = nextModel;
        changed = true;
      }
      this.rememberModel(nextModel);
    }
    const nextThinking = this.usableAgentThinking(thinkingLevel);
    if (nextThinking) {
      if (nextThinking !== inst.thinkingLevel) {
        inst.thinkingLevel = nextThinking;
        changed = true;
      }
      this.rememberEffort(inst, nextThinking);
    }
    const nextUsage = usage === undefined ? null : this.usableAgentUsage(usage);
    if (nextUsage && nextUsage !== inst.usage) {
      inst.usage = nextUsage;
      changed = true;
    }
    const nextPermissions = this.usableAgentPermission(permissions);
    if (nextPermissions && nextPermissions !== inst.permissionMode) {
      inst.permissionMode = nextPermissions;
      changed = true;
    }
    if (changed) this.sendAgentStatus(inst, expected);
    // /model and the first status line must not wait for the next run to
    // pin the roster. Same-model sidecar repeats do not rewrite the file.
    if (modelChanged && inst.persist) this.savePlanRoster(inst);
  }

  private sendAgentStatus(inst: AgentTerminalInstance, expected?: PtyRendererSendTarget | null): void {
    if (inst.type !== "agent") return;
    this.send("agent:status", {
      terminalId: inst.id,
      model: inst.model,
      thinkingLevel: inst.thinkingLevel,
      usage: inst.usage,
    }, expected);
  }

  /** Silently remember the last-used model per provider so fresh sessions
   *  reopen on it instead of the provider default. */
  private rememberModel(full: string): void {
    const cut = full.indexOf("/");
    if (cut < 1 || cut === full.length - 1) return;
    const next = recordRecentModel(this.preferences.recentModels ?? [], full.slice(0, cut), full.slice(cut + 1));
    if (JSON.stringify(next) === JSON.stringify(this.preferences.recentModels ?? [])) return;
    this.commitPreferencePatch({ recentModels: next }, false).then(
      () => undefined,
      (err) => {
        console.warn(`[main] recent model save failed: ${(err as Error).message}`);
      },
    );
  }

  /** Silently remember a file the renderer opened, so an empty Quick Open
   *  leads with it. The renderer requests, main validates and persists. */
  private rememberFile(projectId: unknown, relPath: unknown): void {
    if (typeof projectId !== "string" || typeof relPath !== "string") return;
    if (!this.projects.has(projectId)) return;
    const next = recordRecentFile(this.preferences.recentFiles ?? [], projectId, relPath);
    if (JSON.stringify(next) === JSON.stringify(this.preferences.recentFiles ?? [])) return;
    this.commitPreferencePatch({ recentFiles: next }, false).then(
      () => undefined,
      (err) => {
        console.warn(`[main] recent file save failed: ${(err as Error).message}`);
      },
    );
  }

  /** Silently remember the last-used effort so fresh sessions reopen on it
   *  instead of the core default. Worldline candidates run explicit specs;
   *  their levels never become the user default. */
  private rememberEffort(inst: AgentTerminalInstance, level: string): void {
    if (this.runtime.hasCandidateSidecar(inst.id)) return;
    if ((this.preferences.defaultEffort ?? null) === level) return;
    this.commitPreferencePatch({ defaultEffort: level }, false).then(
      () => undefined,
      (err) => {
        console.warn(`[main] effort save failed: ${(err as Error).message}`);
      },
    );
  }
  private rememberedAgentSettings(): { model: string | null; thinkingLevel: null } | null {
    const [first] = this.preferences.recentModels ?? [];
    if (!first) return null;
    return { model: `${first.provider}/${first.model}`, thinkingLevel: null };
  }

  /** Serialize spawn so concurrent clicks cannot interleave roster writes. */
  private userTerminalCreation: Promise<void> = Promise.resolve();

  private async createUserTerminal(opts: Parameters<TerminaApp["createTerminal"]>[1], restoring = false): Promise<AgentTerminalInstance> {
    const previous = this.userTerminalCreation;
    let release!: () => void;
    this.userTerminalCreation = new Promise<void>((done) => { release = done; });
    await previous;
    try {
      if (opts?.projectId && !this.projects.has(opts.projectId)) throw new Error("unknown project");
      const project = (opts?.projectId ? this.projects.get(opts.projectId) : undefined) ?? this.project();
      if (this.disposed || (!restoring && project && this.projectIsSwitching(project.id))) throw new Error("the project is changing");
      const sourceSessionFile = project && opts?.resume?.sessionId
        ? await this.coreSessionFile(opts.resume.sessionId, project.cwd) : opts?.resume?.sessionFile;
      if (restoring && sourceSessionFile && project?.worldlines) {
        const existing = await project.worldlines.openMigratedSession(sourceSessionFile);
        if (existing) {
          if (!existing.ok || !existing.terminalId) throw new Error(existing.error ?? "the saved session could not reopen");
          const restored = this.runtime.get(existing.terminalId);
          if (!restored) throw new Error("the saved session closed during restore");
          return restored;
        }
      }
      return await this.createTerminal(project?.cwd, opts);
    } finally { release(); }
  }

  // Keep: terminal spawn/exit stay on TerminaApp; TerminalRuntime owns the instance map.
  private async createTerminal(
    cwd?: string,
    opts?: {
      type?: "agent" | "shell";
      shell?: string;
      engine?: "core";
      readOnly?: boolean;
      workspaceId?: string;
      projectId?: string;
      id?: string;
      fromTerminalId?: string;
      launch?: { cmd: string; args: string[]; env: Record<string, string | undefined> };
      /** Candidate-owned tailer, already watching before the PTY is spawned. */
      sidecarTailer?: SidecarTailer;
      /** The candidate tailer was armed before spawn; do not reset its cursor
       * after the child has had a chance to publish session_ready. */
      skipSidecarWatch?: boolean;
      persist?: boolean;
      skipRosterSave?: boolean;
      resume?: { sessionId: string | null; sessionFile: string | null };
      /** Roster-pinned model for core resume: the session's own last model. */
      model?: string | null;
      /** Original Codex TUI. Not the core engine. */
      cli?: ExternalCli;
      /** That CLI's saved conversation, resumed when the CLI supports it. */
      cliSession?: string;
      /** Internal strict dispatch fence, checked again immediately before PTY spawn. */
      spawnGuard?: () => void;
    },
  ): Promise<AgentTerminalInstance> {
    // Terminal creation crosses several awaits (provider/session setup and
    // process spawn). Preserve the requesting document so a late completion
    // cannot publish its list into a replacement renderer.
    opts?.spawnGuard?.();
    const rendererTarget = this.captureRendererSendTarget();
    const externalCli: ExternalCli | undefined = opts?.cli;
    const type = externalCli ? "shell" : (opts?.type ?? "agent");
    const persist = opts?.persist ?? (!opts?.launch && !opts?.id);
    const requestedProject = opts?.projectId ? this.projects.get(opts.projectId) ?? null : null;
    const workspaceId =
      opts?.workspaceId ?? requestedProject?.workspaces.values().next().value?.id ?? this.primaryWorkspace(requestedProject ?? undefined)?.id ?? this.primaryWorkspace()?.id ?? "";
    const owner = this.projectOfWorkspace(workspaceId) ?? requestedProject ?? this.project();
    const terminalRoot = cwd ?? owner?.workspaces.get(workspaceId)?.root ?? owner?.cwd ?? this.terminalCwd();
    let id = opts?.id;
    if (id && this.runtime.has(id)) {
      // Two projects both restore term-1. Keep the session; never overwrite a live pty.
      if (!persist) throw new Error(`terminal ${id} already exists`);
      id = this.allocateTerminalId();
    } else if (id) {
      this.noteTerminalId(id);
    } else {
      id = this.allocateTerminalId();
    }
    if (opts?.engine !== undefined && opts.engine !== "core") {
      throw new Error("core is the only engine");
    }
    let cmd: string;
    let args: string[];
    let shellName: string | undefined;
    let shellPath: string | undefined;
    let env: Record<string, string | undefined>;
    let sessionId = persist ? opts?.resume?.sessionId ?? null : null;
    let sessionFile = persist ? opts?.resume?.sessionFile ?? null : null;
    let externalSessionId: string | null = null;
    if (opts?.launch) {
      // A worldline candidate: the sandbox wraps the core binary.
      cmd = opts.launch.cmd;
      args = opts.launch.args;
      env = { ...opts.launch.env, TERMINA_TERMINAL_ID: id };
    } else if (externalCli) {
      const spec = externalCliLaunch(externalCli);
      await this.paths.warmHostPath();
      const bin = this.paths.findOnHostPath(spec.bin);
      if (!bin) throw new Error(`${spec.bin} is not installed`);
      const nodePath = resolveHookNode(bin, (name) => this.paths.findOnHostPath(name));
      if (!nodePath) throw new Error(`node was not found beside ${spec.bin}`);
      const hooks = await this.ensureExternalHooks();
      const scriptPath = join(this.userDataDir, "external-hook.mjs");
      await writeHookScript(scriptPath);
      const command = hookCommand(nodePath, scriptPath);
      const prepared = await prepareExternalCli(externalCli, command, { userData: this.userDataDir });
      opts?.spawnGuard?.();
      const resumeArgs = externalCliResumeArgs(externalCli, opts?.cliSession);
      if (resumeArgs.length > 0) externalSessionId = opts!.cliSession!;
      cmd = bin;
      args = [...prepared.args, ...resumeArgs];
      shellName = spec.label;
      shellPath = bin;
      env = {
        ...filterAgentEnvironment(process.env),
        ...prepared.env,
        PATH: this.paths.hostPathEnv(),
        TERMINA_EXTERNAL_HOOK_SOCKET: hooks.socketPath,
      };
      sessionId = null;
      sessionFile = null;
    } else if (type === "shell") {
      const shells = await detectShells();
      opts?.spawnGuard?.();
      const hooks = await this.ensureExternalHooks();
      const scriptPath = join(this.userDataDir, "external-hook.mjs");
      await writeHookScript(scriptPath);
      await this.paths.warmHostPath();
      const nodePath = this.paths.findOnHostPath("node");
      if (nodePath) {
        await prepareInstalledExternalClis(hookCommand(nodePath, scriptPath), {
          userData: this.userDataDir,
          home: homedir(),
        });
      }
      opts?.spawnGuard?.();
      const chosen = opts?.shell && existsSync(opts.shell) ? { path: opts.shell, name: basename(opts.shell) } : shells[0] ?? { path: "/bin/zsh", name: "zsh" };
      cmd = chosen.path;
      args = [];
      shellName = chosen.name;
      shellPath = chosen.path;
      env = { ...process.env, TERMINA_EXTERNAL_HOOK_SOCKET: hooks.socketPath };
    } else if (type === "agent") {
      // In-house engine. Timeline and modified list consume its sidecar
      // contract. ELECTRON_RUN_AS_NODE cannot read inside the asar; spawn
      // the unpacked copy.
      cmd = process.execPath;
      args = [
        coreEngineBinary(),
        ...thinkingStartupArgs(this.preferences.showThinking),
      ];
      if (persist) {
        const sessionCwd = terminalRoot;
        const sessionDir = await this.coreProjectSessionDir(sessionCwd);
        opts?.spawnGuard?.();
        await this.reclaimUnusedEmptyCoreSessions(sessionDir);
        opts?.spawnGuard?.();
        sessionFile = sessionId && isCoreSessionId(sessionId) ? await this.coreSessionFile(sessionId, sessionCwd) : null;
        opts?.spawnGuard?.();
        if (!sessionFile || this.sessionFileInUse(sessionFile)) {
          sessionId = `core-${randomUUID()}`;
          sessionFile = await this.coreSessionFile(sessionId, sessionCwd);
          opts?.spawnGuard?.();
        }
      } else {
        sessionId = null;
        sessionFile = null;
      }
      env = {
        ...cleanEnv(),
        ELECTRON_RUN_AS_NODE: "1",
        TERMINA_TERMINAL_ID: id,
        TERMINA_EVENTS_DIR: this.eventsDir,
        ...(opts?.readOnly ? { TERMINA_CORE_READ_ONLY: "1" } : {}),
      };
      if (sessionFile) env.TERMINA_CORE_SESSION_FILE = sessionFile;
      else delete env.TERMINA_CORE_SESSION_FILE;
      if (sessionId) env.TERMINA_CORE_SESSION_ID = sessionId;
      else delete env.TERMINA_CORE_SESSION_ID;
      const resuming = Boolean(sessionFile && sessionBundleHasContent(sessionFile));
      if (resuming) env.TERMINA_CORE_RESUME = "1";
      else delete env.TERMINA_CORE_RESUME;
      // Fresh sessions reopen on the last-used effort; resumed bundles keep
      // their own saved level, and agent-core clamps per model regardless.
      const defaultEffort = this.usableAgentThinking(this.preferences.defaultEffort ?? null);
      if (defaultEffort) env.TERMINA_CORE_EFFORT = defaultEffort;
      else delete env.TERMINA_CORE_EFFORT;
      // Explicit remote-resolution opt-in, minted per spawn from the
      // companion preference. Absent, the agent emits no prompt/command
      // text in intervention sidecar events and watches no remote ack.
      if (this.preferences.companionEnabled) env.TERMINA_CORE_COMPANION = "1";
      else delete env.TERMINA_CORE_COMPANION;
      const pin = this.usableAgentModel(opts?.model) ?? this.copiedCoreModel(opts?.fromTerminalId);
      if (pin) {
        const cut = pin.indexOf("/");
        env.TERMINA_CORE_PROVIDER = pin.slice(0, cut);
        env.TERMINA_CORE_MODEL = pin.slice(cut + 1);
      } else if (!resuming) {
        // Fresh session without a source tab: reopen on the last-used model.
        // agent-core ignores the pin when that provider is no longer authenticated.
        const remembered = this.rememberedAgentSettings()?.model;
        const cut = remembered?.indexOf("/") ?? -1;
        if (remembered && cut > 0) {
          env.TERMINA_CORE_PROVIDER = remembered.slice(0, cut);
          env.TERMINA_CORE_MODEL = remembered.slice(cut + 1);
        }
      }
      // No TERMINA_CORE_APPROVE bypass here: primary terminals ask the host
      // (dialog outside the pty) for every bash run. Sandboxed worldline
      // candidates alone auto-approve via electron/worldlines/.
    } else {
      throw new Error("unsupported terminal type");
    }
    const sidecarTailer = opts?.sidecarTailer ?? this.tailer;
    const shellRoot = type === "shell" ? await fsRealpath(terminalRoot) : null;
    let admittedGeneration: number | undefined;
    let inst: AgentTerminalInstance;
    try {
      inst = this.runtime.spawn({
        id,
        cwd: shellRoot ?? terminalRoot,
        workspaceId,
        type,
        shellName,
        cmd,
        args,
        env,
        tailer: sidecarTailer,
        skipSidecarWatch: opts?.skipSidecarWatch,
        rendererTarget,
        beforeSpawn: (target) => {
          opts?.spawnGuard?.();
          // CLI control is a primary-terminal capability. Worldline candidates
          // run sandboxed copies and must never reach the app's control socket.
          if (!opts?.launch) {
            env.TERMINA_TERMINAL_ID = target.id;
            env.TERMINA_TERMINAL_GENERATION = String(target.generation);
            if (this.cliServer) {
              env.TERMINA_CLI_SOCK = this.cliServer.socketPath;
              env.TERMINA_CLI_TOKEN = this.cliServer.token;
            }
          }
          if (type === "shell" && this.externalHooks) {
            env.TERMINA_EXTERNAL_HOOK_TOKEN = this.externalHooks.server.issue(target.id, target.generation);
          }
          if (this.disposed || (owner && this.projects.get(owner.id) !== owner)) throw new Error("project closed before terminal startup");
          if (!shellRoot) return;
          const writer = this.sourceWorkspaceWriter(shellRoot);
          if (writer) throw new Error(`Source files overlap with a file operation in ${writer.root}. Try again after it finishes.`);
          const admission = this.sourceAdmissions.admit({
            ...target, root: shellRoot, groupId: `shell:${shellRoot}`, kind: "shell",
          });
          if (!admission.ok) throw new Error(this.sourceConflictText(admission.conflict));
          admittedGeneration = target.generation;
          this.sourceAdmissions.start(target.id, target.generation);
        },
        setup: (created) => {
          created.projectId = owner?.id ?? null;
          created.persist = persist;
          created.readOnly = opts?.readOnly === true;
          created.shellPath = shellPath;
          created.sessionId = sessionId;
          created.sessionFile = sessionFile;
          if (type === "shell") created.observesExternalHooks = true;
          if (externalCli) created.externalCli = externalCli;
          created.externalSessionId = externalSessionId;
          if (type === "agent") created.engine = "core";
          if (type === "agent" && !opts?.launch) {
            const provider = env.TERMINA_CORE_PROVIDER?.trim() ?? "";
            const modelName = env.TERMINA_CORE_MODEL?.trim() ?? "";
            if (provider && modelName) {
              const provisional = this.usableAgentModel(`${provider}/${modelName}`);
              if (provisional) created.model = provisional;
            }
            if (env.TERMINA_CORE_RESUME !== "1") {
              const thinking = this.usableAgentThinking(env.TERMINA_CORE_EFFORT ?? null);
              if (thinking) created.thinkingLevel = thinking;
            }
          }
        },
      });
    } catch (error) {
      if (admittedGeneration !== undefined) this.sourceAdmissions.remove(id, admittedGeneration);
      this.externalHooks?.server.revoke(id);
      throw error;
    }
    if (owner) {
      owner.workspaces.get(workspaceId)?.terminalIds.add(id);
      owner.terminalIds.add(id);
      if (persist && !opts?.skipRosterSave) this.saveTerminalRoster(owner);
    }
    // watchReady for candidates runs before the instance exists; publish a
    // hold that landed in that window now that foldActivity can see the pane.
    if (type === "agent" && sidecarTailer.isHeld(inst.id)) {
      this.foldActivity(inst, { t: "sidecar_hold", seq: inst.timelineSeq, at: Date.now(), held: true }, rendererTarget);
    }
    if (type === "agent" && owner) {
      const mineRefresh = owner.mineCommit.catch(() => undefined).then(() => this.writeMineContext(owner));
      owner.mineCommit = mineRefresh;
      void mineRefresh.catch((err) => console.warn(`[main] could not refresh mine context: ${(err as Error).message}`));
    }
    // Orient the first turn without discovery tool calls. Refreshes follow
    // watcher bursts through scheduleProjectSnapshot.
    if (type === "agent") {
      // A new terminal must not inherit a previous incarnation's green context.
      this.writeVerifyContext(inst);
      void this.writeProjectSnapshot(inst);
    }
    this.sendInstances(rendererTarget);
    return inst;
  }

  /**
   * Still mapped: drain already finished. Capture owner, expire preflights,
   * fold exit, and discard the core session before the runtime releases the id.
   */
  private async handlePtyExitBeforeRelease(
    inst: AgentTerminalInstance,
    rendererTarget: PtyRendererSendTarget | null,
    details: { code: number; origin: "native" | "forced"; drained: boolean },
  ): Promise<void> {
    console.log(`[main] terminal ${inst.id} (${inst.type}) exited code=${details.code}${details.origin === "forced" ? " (forced cleanup)" : ""}`);
    if (!details.drained) {
      console.warn(`[main] terminal ${inst.id} exit drain timed out; dropping retained output`);
    }
    if (inst.captureTimer) {
      clearTimeout(inst.captureTimer);
      inst.captureTimer = null;
    }
    for (const [token, pending] of [...this.pendingPreflights]) {
      if (pending.terminalId !== inst.id) continue;
      clearTimeout(pending.timer);
      this.releaseWriteLease(pending.workspaceId, pending.leaseRequester);
      this.pendingPreflights.delete(token);
    }
    // The exit marker was delivered and acknowledged by PtyEgressScheduler;
    // it is not sent through the unsequenced generic channel.
    this.closeRunOnExit(inst);
    this.externalHooks?.server.revoke(inst.id);
    this.foldActivity(inst, { t: "pty_exit", seq: inst.timelineSeq, at: Date.now() }, rendererTarget);
    void this.cleanupPromptPayloads(inst);
    for (const event of inst.timeline) {
      this.resolveTimelineContentFill(event);
      if (event.stateId) void this.releaseStateIfUnused(event.stateId, inst.id, event.seq, this.projectOfTerminal(inst.id));
    }
    // Resolve the owner before the map delete. projectOfTerminal reads
    // the terminal map, so a lookup after the delete finds no project.
    // Snapshot persistOwner here: a later recompute could skip the roster
    // save the old path always paired with discard. Empty-bundle reclaim
    // is independent of that roster write — quit and project switch still
    // have to free unused sessions.
    const exitOwner = this.projectOfTerminal(inst.id);
    const persistOwner = inst.persist && exitOwner && !this.disposed && !this.projectIsSwitching(exitOwner.id) ? exitOwner : null;
    this.ptyExitOwners.set(inst, { exitOwner, persistOwner });
    await this.discardCoreSession(inst).catch((error) => {
      console.warn(`[main] could not discard exited core session ${inst.id}: ${(error as Error).message}`);
    });
  }

  /** Map/watch/queue/egress already released. */
  private handlePtyExitAfterRelease(
    inst: AgentTerminalInstance,
    rendererTarget: PtyRendererSendTarget | null,
    _details: { code: number; origin: "native" | "forced"; drained: boolean },
  ): void {
    const captured = this.ptyExitOwners.get(inst);
    this.ptyExitOwners.delete(inst);
    const exitOwner = captured?.exitOwner ?? (inst.projectId ? this.projects.get(inst.projectId) ?? null : null);
    const persistOwner = captured ? captured.persistOwner : null;
    this.busyAgents.delete(inst.id);
    this.activityInputs.delete(inst.id);
    this.lastActivityKey.delete(inst.id);
    this.autoVerifyTasks.delete(inst.id);
    this.autoVerifyFailures.delete(inst.id);
    const verifyWaiters = this.verifyWaiters.get(inst.id);
    if (verifyWaiters) {
      this.verifyWaiters.delete(inst.id);
      for (const resolve of verifyWaiters) {
        resolve({ state: "cancelled", command: "", summary: "Terminal closed before verify completed" });
      }
    }
    exitOwner?.workspaces.get(inst.workspaceId)?.terminalIds.delete(inst.id);
    exitOwner?.terminalIds.delete(inst.id);
    if (persistOwner) this.saveTerminalRoster(persistOwner);
    exitOwner?.worldlines?.terminalExited(inst.id);
    // A closed owner takes its background runs with it: no API burns for
    // a dead terminal, and no orphan results land nowhere.
    this.subagents.killOwner(inst.id, "terminal closed");
    this.sourceAdmissions.finish(inst.id, inst.generation);
    // Exiting before settlement also releases the assignment and retains review.
    const dispatchExit = this.dispatchRuns.get(inst.id);
    if (dispatchExit) {
      const ownerInst = this.runtime.get(dispatchExit.ownerId);
      const task = ownerInst ? findTaskByText(ownerInst.plan, dispatchExit.taskText) : undefined;
      const end = inst.interruptedAt !== undefined || _details.origin === "forced" || _details.code === 0
        ? "interrupted" : "failed";
      const outcome = task ? settleDispatchTask(task, inst, end) : end;
      this.writeDispatchSettleNote(inst, outcome);
      this.noteDispatchTaskDone(inst, ownerInst, task, dispatchExit.taskText, outcome);
      if (ownerInst) {
        this.collectWorker(inst, ownerInst, rendererTarget);
        this.savePlanRoster(ownerInst);
        this.sendPlan(ownerInst, rendererTarget);
      }
      this.dispatchRuns.delete(inst.id);
      this.dispatchWorkers.delete(inst.id);
    }
    this.sendInstances(rendererTarget);
  }

  // ------------------------------------------------------------- verify ----

  /**
   * Start one automatic verify after a dispatch worker completed its paths.
   * Only when the owner is idle and no sibling worker is still running:
   * a running agent must not have tests execute under its edits. One shot per
   * settle; never retried, cancellable through the normal verify path. A task
   * that settles while siblings run retains its path evidence; the last
   * settling worker triggers the single verify covering all of them.
   */
  private maybeAutoVerify(owner: AgentTerminalInstance, taskText: string | null): void {
    if (!taskText || owner.busy || owner.closed) return;
    if (this.verifyRuns.has(owner.id) || this.autoVerifyTasks.has(owner.id)) return;
    for (const id of this.dispatchGroupIds(owner.id)) {
      if (id === owner.id) continue;
      const sibling = this.runtime.get(id);
      if (sibling && !sibling.closed && sibling.busy) return;
    }
    this.autoVerifyTasks.set(owner.id, taskText);
    void this.runVerify(owner.id).then((result) => {
      if (!result.ok) this.autoVerifyTasks.delete(owner.id);
    });
  }

  /**
   * Re-verify after the owner's own run settled with a failing verify on
   * record. Same idle/sibling/overlap guards as the worker path; the finish
   * path counts the attempt and stops the loop at the cap.
   */
  private maybeAutoReverify(owner: AgentTerminalInstance): void {
    const attempts = this.autoVerifyFailures.get(owner.id);
    if (attempts === undefined || owner.busy || owner.closed) return;
    if (this.verifyRuns.has(owner.id) || this.autoVerifyTasks.has(owner.id)) return;
    for (const id of this.dispatchGroupIds(owner.id)) {
      if (id === owner.id) continue;
      const sibling = this.runtime.get(id);
      if (sibling && !sibling.closed && sibling.busy) return;
    }
    void this.runVerify(owner.id).then((result) => {
      if (!result.ok) this.autoVerifyTasks.delete(owner.id);
    });
  }

  /** One funnel for every `verify:state` push so attention notifications observe the same verdicts. */
  private setVerifyState(terminalId: string, verify: VerifyInfo, expected?: PtyRendererSendTarget | null): void {
    this.send("verify:state", { terminalId, verify }, expected);
    this.attentionNotifier.noteVerify(this.attentionSource(terminalId), verify);
    this.companionServer?.notifyChange();
    if (verify.state !== "running") {
      // Optional chaining: verify-completion.test.ts runs this method without
      // the constructor fields.
      const waiters = this.verifyWaiters?.get(terminalId);
      if (waiters) {
        this.verifyWaiters.delete(terminalId);
        for (const resolve of waiters) resolve(verify);
      }
    }
  }

  private invalidateWorkspaceVerify(ws: WorkspaceState, reason: string, currentTree?: string): void {
    if (this.disposed || this.projectIsSwitching(this.projectOfWorkspace(ws.id)?.id)) return;
    const version = ws.watcher?.sourceVersion();
    const currentSource = currentTree && version ? {
      workspaceId: ws.id, root: ws.root, tree: currentTree, generation: ws.generation,
      revision: version.revision, observationEpoch: version.observationEpoch,
    } : undefined;
    for (const inst of this.runtime.values()) {
      if (inst.closed || inst.workspaceId !== ws.id) continue;
      if (currentTree && isVerifySourceCurrent(inst.verify.source, currentSource)) continue;
      const verify = invalidateVerify(inst.verify, reason);
      if (verify === inst.verify) continue;
      inst.verify = verify;
      this.savePlanRoster(inst);
      this.writeVerifyContext(inst);
      this.setVerifyState(inst.id, verify);
    }
  }

  /** Live Verify uses the same Rust capture and idle fence as run preflight. */
  private async captureVerifySource(ownerId: string, cwd: string): Promise<VerifySource | undefined> {
    const project = this.projectOfTerminal(ownerId);
    const owner = this.runtime.get(ownerId);
    const ws = owner ? this.workspaceOfTerminal(owner) : null;
    const watcher = ws?.watcher;
    if (!project || !ws || !watcher || (!sameUserPath(ws.root, cwd) && !pathInside(ws.root, cwd))) return undefined;
    let state: SourceState | null = null;
    try {
      const store = await project.storePromise;
      if (!store || ws.watcher !== watcher) return undefined;
      state = await this.captureStable(store, ws, { root: ws.root, gitDir: ws.primary ? store.sourceGitDir : join(ws.root, ".git") });
      const version = watcher.sourceVersion();
      const generation = ws.generation;
      if (!version) return undefined;
      await watcher.observeCapturedSourcePaths(await store.treePaths(state.commit));
      const after = watcher.sourceVersion();
      return after && after.activityRevision === version.activityRevision && after.revision === version.revision
        && after.observationEpoch === version.observationEpoch && ws.watcher === watcher && ws.generation === generation
        ? { workspaceId: ws.id, root: ws.root, tree: state.tree, generation, revision: version.revision, observationEpoch: version.observationEpoch } : undefined;
    } catch (err) {
      console.warn(`[main] Verify source could not be validated: ${String(err)}`);
      return undefined;
    } finally {
      if (state) await this.releaseStateIfUnused(state.commit, undefined, undefined, project);
    }
  }

  private releaseVerifyAdmission(ownerId: string, owner: AgentTerminalInstance): void {
    if (this.verifyRuns.get(ownerId) === owner) this.verifyRuns.delete(ownerId);
  }

  private async runVerify(ownerId: string): Promise<{ ok: boolean; error?: string }> {
    const owner = this.runtime.get(ownerId);
    if (!owner) return { ok: false, error: "terminal not found" };
    // The verify job can outlive several awaits (and the process itself can
    // run for minutes). Keep its pushes owned by the document that requested
    // it; a replacement renderer must hydrate from fresh state instead.
    const rendererTarget = this.captureRendererSendTarget();
    const verifyOwnerId = this.projectOfTerminal(ownerId)?.id;
    if (this.disposed || this.projectIsSwitching(verifyOwnerId)) return { ok: false, error: "the project is changing" };
    if (this.verifyRuns.has(ownerId) || this.verifyJobs.has(ownerId)) return { ok: false, error: "a verify run is already in progress" };
    this.verifyRuns.set(ownerId, owner);
    // Run candidate tests inside the candidate sandbox. The tests cannot write
    // the primary project.
    const verifyOwner = this.projectOfTerminal(ownerId);
    const candidate = verifyOwner?.worldlines?.candidateSandboxOf(ownerId) ?? null;
    const cwd = candidate?.root ?? owner.cwd;
    let tc: { command: string; args: string[]; label: string } | null;
    try {
      tc = await detectTestCommand(cwd);
    } catch (err) {
      this.releaseVerifyAdmission(ownerId, owner);
      return { ok: false, error: `could not detect the test command: ${(err as Error).message}` };
    }
    if (!tc) {
      this.releaseVerifyAdmission(ownerId, owner);
      return { ok: false, error: "no test command detected (looked for package.json scripts, pytest, cargo, go)" };
    }
    const ownerAdmitted = (): boolean => !this.disposed && !owner.closed && !this.projectIsSwitching(verifyOwnerId)
      && this.runtime.get(ownerId) === owner
      && (!candidate || (!!verifyOwner?.worldlines?.candidateSandboxOf(ownerId) && existsSync(candidate.root)));
    if (!ownerAdmitted()) {
      this.releaseVerifyAdmission(ownerId, owner);
      return { ok: false, error: "the project is changing" };
    }

    const sourceWorkspace = this.workspaceOfTerminal(owner);
    const sourceWatcher = sourceWorkspace?.watcher;
    let testedSource: VerifySource | undefined;
    let startedAt = 0;
    let child: ReturnType<typeof spawn>;
    let verifyProfilePath: string | null = null;
    let verifyProfileParent: PromotionFsIdentity | null = null;
    try {
      const sourceTask = this.captureVerifySource(ownerId, cwd);
      this.trackRecordingTask(sourceTask);
      testedSource = await sourceTask;
      const shells = await detectShells();
      const shell = shells[0] ?? { path: "/bin/zsh", name: "zsh" };
      const cmdline = `${tc.command} ${tc.args.map(quoteShellArg).join(" ")}`;
      if (candidate) {
        const generated = await this.createBoundEvidenceProfile(candidate);
        verifyProfilePath = generated.path;
        verifyProfileParent = generated.parentIdentity;
      }
      const launch = candidate ? candidateSandboxLaunch(verifyProfilePath!, [shell.path, "-c", cmdline]) : null;
      const command = launch?.cmd ?? shell.path;
      const args = launch?.args ?? ["-c", cmdline];
      const env = candidate
        ? { ...candidateEnv(null), HOME: candidate.homeDir, TMPDIR: candidate.tmpDir, TERMINA_EVENTS_DIR: candidate.eventsDir }
        : { ...verifyEnv() };
      if (!ownerAdmitted()) throw new Error("the project is changing");
      startedAt = Date.now();
      child = spawn(command, args, {
        cwd,
        detached: process.platform !== "win32",
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      if (verifyProfilePath && verifyProfileParent) {
        await this.removeBoundEvidenceProfile(verifyProfilePath, verifyProfileParent);
      }
      this.releaseVerifyAdmission(ownerId, owner);
      if (this.runtime.get(ownerId) === owner && !owner.closed && !this.projectIsSwitching(verifyOwnerId)) {
        const verify = invalidateVerify(owner.verify, "Verification could not be started");
        if (verify !== owner.verify) {
          owner.verify = verify;
          this.savePlanRoster(owner);
          this.writeVerifyContext(owner);
          this.setVerifyState(ownerId, verify, rendererTarget);
        }
      }
      return { ok: false, error: `could not start the background test: ${(err as Error).message}` };
    }

    let output = "";
    let finished = false;
    let timedOut = false;
    let cleanupPromise: Promise<boolean> | null = null;
    let cleanupDone = false;
    let cleanupWaitAttached = false;
    let pendingFinish: { code: number | null; how: VerifyResultState } | null = null;
    const requestCleanup = (signal: NodeJS.Signals, graceMs = 1_500): Promise<boolean> => {
      cleanupPromise ??= terminateSandboxProcessGroup(child, signal, graceMs);
      if (!cleanupWaitAttached) {
        cleanupWaitAttached = true;
        void cleanupPromise.then(
          () => {
            cleanupDone = true;
            finishAfterCleanup();
          },
          () => {
            cleanupDone = true;
            finishAfterCleanup();
          },
        );
      }
      return cleanupPromise;
    };
    const job: VerifyJob = { child, interrupted: false, cleanup: requestCleanup };
    this.verifyJobs.set(ownerId, job);
    const appendOutput = (data: Buffer | string): void => {
      output = (output + data.toString()).slice(-MAX_VERIFY_OUTPUT);
    };
    const finishNow = async (code: number | null, how: VerifyResultState): Promise<void> => {
      if (finished) return;
      finished = true;
      clearTimeout(verifyTimer);
      const finishedAt = Date.now();
      const liveOwner = this.runtime.get(ownerId);
      const ownsAutoTask = this.verifyJobs.get(ownerId) === job && (!liveOwner || liveOwner === owner);
      const autoTask = ownsAutoTask ? this.autoVerifyTasks.get(ownerId) ?? null : null;
      if (ownsAutoTask) this.autoVerifyTasks.delete(ownerId);
      const wasLooping = ownsAutoTask && this.autoVerifyFailures.has(ownerId);
      if (verifyProfilePath) {
        const profilePath = verifyProfilePath;
        const profileParent = verifyProfileParent;
        verifyProfilePath = null;
        verifyProfileParent = null;
        if (profileParent) void this.removeBoundEvidenceProfile(profilePath, profileParent);
      }
      try {
        if (!ownerAdmitted() || this.verifyJobs.get(ownerId) !== job) return;
        const sourceTask = this.captureVerifySource(ownerId, cwd);
        this.trackRecordingTask(sourceTask);
        const currentSource = await sourceTask;
        if (!ownerAdmitted() || this.verifyJobs.get(ownerId) !== job) return;
        if (job.interrupted && how !== "timeout") how = "cancelled";
        let summary = how === "pass" ? "tests green" : how === "timeout" ? "tests timed out" : how === "cancelled" ? "cancelled" : "tests failing";
        let failed: { count: number; names: string[] } | null = null;
        if (how === "fail") {
          try {
            const parsed = parseFailingTests(output);
            if (parsed.count > 0) {
              failed = parsed;
              summary = verifyFailSummary(parsed);
            }
          } catch {
            /* Keep the generic failing summary. Parsing never fails the run. */
          }
        }
        const verdict: VerifyInfo = {
          state: how, command: tc.label, summary, source: testedSource,
          result: { state: how, exitCode: code, startedAt, finishedAt },
        };
        // Capture cleanup also awaits Rust. Re-read observation after those
        // awaits, immediately before certifying; running invalidation is deferred.
        const liveWorkspace = this.workspaceOfTerminal(owner);
        const liveVersion = sourceWatcher?.sourceVersion();
        const liveSource = liveWorkspace && liveVersion && currentSource ? {
          workspaceId: liveWorkspace.id, root: liveWorkspace.root, tree: currentSource.tree,
          generation: liveWorkspace.generation, revision: liveVersion.revision, observationEpoch: liveVersion.observationEpoch,
        } : undefined;
        const current = liveWorkspace === sourceWorkspace && liveWorkspace?.watcher === sourceWatcher
          && isVerifySourceCurrent(testedSource, currentSource) && isVerifySourceCurrent(currentSource, liveSource);
        owner.verify = current ? verdict : invalidateVerify(verdict,
          testedSource && currentSource ? "Source changed during verification" : "The tested source could not be validated");
        owner.verifyOutput = verifyOutputTail(output);
        this.savePlanRoster(owner);
        this.writeVerifyContext(owner, failed);
        if (owner.verify.state === "stale") {
          this.autoVerifyFailures.delete(ownerId);
          if (autoTask || wasLooping) {
            this.appendMailboxNote(ownerId, `## Auto-verify\n\n${autoTask ? `Task: ${autoTask}\n` : ""}Result: outdated — ${owner.verify.staleReason}. Run Verify again against stable source.`);
          }
          this.setVerifyState(ownerId, owner.verify, rendererTarget);
          return;
        }
        this.finalizePlan(owner, rendererTarget);
        if (autoTask && how !== "cancelled") {
          const verdict = how === "pass" ? "✅ auto-verify passed" : how === "timeout" ? "⏰ auto-verify timed out" : "❌ auto-verify failed";
          this.appendMailboxNote(ownerId, `## Auto-verify\n\nTask: ${autoTask}\nResult: ${verdict} — \`${summary}\``);
        }
        if (how === "pass" || how === "cancelled") {
          this.autoVerifyFailures.delete(ownerId);
          if (how === "pass" && wasLooping && !autoTask) {
            this.appendMailboxNote(ownerId, `## Auto-verify\n\nResult: ✅ verify passed — \`${summary}\``);
          }
        } else if (how === "timeout") {
          // A timed-out suite usually hangs again; retrying would burn up to
          // three 10-minute runs. Report it and stop the loop.
          this.autoVerifyFailures.delete(ownerId);
          if (!autoTask) {
            this.appendMailboxNote(ownerId, `## Verify timed out\n\n\`${summary}\` — automatic re-verify is disabled for timeouts; run Verify manually when the suite is responsive again.`);
          }
        } else {
          const attempts = (this.autoVerifyFailures.get(ownerId) ?? 0) + 1;
          if (attempts >= TerminaApp.MAX_AUTO_VERIFY_ATTEMPTS) {
            this.autoVerifyFailures.delete(ownerId);
            this.appendMailboxNote(ownerId, `## Auto-verify stopped\n\n${attempts} consecutive failed verifies — needs attention before another automatic run.`);
          } else {
            this.autoVerifyFailures.set(ownerId, attempts);
            if (!autoTask) {
              this.appendMailboxNote(ownerId, `## Verify failed\n\n\`${summary}\` — will automatically re-verify when your next run settles (attempt ${attempts} of ${TerminaApp.MAX_AUTO_VERIFY_ATTEMPTS}).`);
            }
          }
        }
        this.setVerifyState(ownerId, owner.verify, rendererTarget);
      } finally {
        if (this.verifyJobs.get(ownerId) === job) {
          this.releaseVerifyAdmission(ownerId, owner);
          this.verifyJobs.delete(ownerId);
        }
      }
    };
    const finishAfterCleanup = (): void => {
      if (!cleanupDone || !pendingFinish || finished) return;
      const pending = pendingFinish;
      pendingFinish = null;
      this.trackRecordingTask(finishNow(pending.code, pending.how));
    };
    const finish = (code: number | null, how: VerifyResultState): void => {
      if (finished) return;
      pendingFinish = { code, how };
      requestCleanup(how === "timeout" ? "SIGKILL" : "SIGTERM");
      finishAfterCleanup();
    };
    const verifyTimer = setTimeout(() => {
      console.warn(`[main] background verify timed out after 600s for ${ownerId}`);
      timedOut = true;
      finish(null, "timeout");
    }, 10 * 60 * 1000);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", appendOutput);
    child.stderr?.on("data", appendOutput);
    child.once("error", (err) => {
      appendOutput(err.message);
      if (!finished) finish(null, job.interrupted ? "cancelled" : "fail");
    });
    child.once("close", (code) => {
      if (!finished) finish(code, timedOut ? "timeout" : job.interrupted ? "cancelled" : code === 0 ? "pass" : "fail");
    });

    owner.verifyOutput = "";
    owner.verify = { state: "running", command: tc.label, summary: "running…", source: testedSource };
    this.setVerifyState(ownerId, owner.verify, rendererTarget);
    return { ok: true };
  }

  private cancelVerifyForComparison(comparisonId: string): void {
    for (const ownerId of [...this.verifyRuns.keys()]) {
      const owner = this.runtime.get(ownerId);
      const workspace = owner ? this.projectOfTerminal(ownerId)?.workspaces.get(owner.workspaceId) : undefined;
      if (workspace?.comparisonId !== comparisonId) continue;
      if (this.verifyJobs.has(ownerId)) this.cancelVerify(ownerId);
      else this.verifyRuns.delete(ownerId);
    }
  }

  private cancelVerify(ownerId: string): { ok: boolean; error?: string } {
    if (!this.runtime.has(ownerId)) return { ok: false, error: "terminal not found" };
    const job = this.verifyJobs.get(ownerId);
    if (!job || !this.verifyRuns.has(ownerId)) return { ok: false, error: "no verify run is in progress" };
    job.interrupted = true;
    void job.cleanup("SIGINT");
    return { ok: true };
  }

  private async drainVerifyJobs(ids: Iterable<string> | null, timeoutMs = 2000): Promise<void> {
    const target = ids === null ? null : new Set(ids);
    const matchingJobs = (): VerifyJob[] =>
      [...this.verifyJobs.entries()]
        .filter(([id]) => target === null || target.has(id))
        .map(([, job]) => job);
    const graceMs = Math.max(25, Math.floor(timeoutMs / 2));
    await Promise.allSettled(matchingJobs().map((job) => job.cleanup("SIGTERM", graceMs)));
    for (const id of [...this.verifyJobs.keys()]) {
      if (target === null || target.has(id)) this.verifyJobs.delete(id);
    }
    for (const id of [...this.verifyRuns.keys()]) {
      if (target === null || target.has(id)) this.verifyRuns.delete(id);
    }
  }

  /** Write the verify result to the context file the bridge extension reads. */
  private writeVerifyContext(owner: AgentTerminalInstance, failed: { count: number; names: string[] } | null = null): void {
    const root = this.eventsBindingOf(owner);
    if (!root) return;
    const eventsDir = this.eventsDirOf(owner);
    const verify = owner.verify;
    const md = formatVerifyContext(verify, owner.verifyOutput, failed);
    const previous = this.verifyContextWrites.get(owner.id) ?? Promise.resolve();
    const task = previous.then(async () => {
      // Serialize immutable verdicts: a late pass must not overwrite stale context.
      if (this.runtime.get(owner.id) !== owner || owner.closed || owner.verify !== verify) return;
      try {
        await writeBoundOwnedFile({
          root: eventsDir,
          rootIdentity: root,
          components: [`verify-${owner.id}.md`],
          parentIdentity: root,
          content: Buffer.from(md),
          mode: 0o600,
          maxBytes: 16 * 1024,
        });
      } catch (err) {
        console.warn(`[main] could not write verify context: ${String(err)}`);
        // Derived context may be absent, but must not retain an obsolete green.
        await this.removeEventLeaf(owner, `verify-${owner.id}.md`);
      }
    });
    this.verifyContextWrites.set(owner.id, task);
    this.trackRecordingTask(task);
    const forget = (): void => {
      if (this.verifyContextWrites.get(owner.id) === task) this.verifyContextWrites.delete(owner.id);
    };
    void task.then(forget, (err) => {
      forget();
      console.warn(`[main] Verify context update failed: ${String(err)}`);
    });
  }

  /**
   * Write the per-turn project snapshot for one agent terminal: a bounded
   * tree inventory so the run starts oriented without spending tool calls
   * on discovery. The hint line stays, but the bytes omit a clock: this file
   * is the first message of the cached prefix, so a timestamp-only refresh
   * would re-bill the whole prompt. An unchanged listing is not rewritten.
   * Skipped silently without an events binding.
   */
  private async writeProjectSnapshot(inst: AgentTerminalInstance): Promise<void> {
    if (inst.type !== "agent" || inst.closed) return;
    const ws = this.workspaceById(inst.workspaceId);
    const root = ws?.root ?? inst.cwd;
    if (!root) return;
    const eventsDir = this.eventsDirOf(inst);
    const binding = this.eventsBindingOf(inst);
    if (!binding) return;
    let snapshot: { entries: string[]; truncated: boolean };
    try {
      snapshot = await listProjectSnapshot(root);
    } catch {
      return;
    }
    if (this.runtime.get(inst.id) !== inst || inst.closed) return;
    const content = formatProjectSnapshot(root, snapshot);
    if (!content) {
      await this.removeEventLeaf(inst, `project-${inst.id}.md`);
      return;
    }
    await writeBoundOwnedFile({
      root: eventsDir,
      rootIdentity: binding,
      components: [`project-${inst.id}.md`],
      parentIdentity: binding,
      content,
      mode: 0o600,
      maxBytes: MAX_PROJECT_SNAPSHOT_BYTES,
      skipIfUnchanged: true,
    }).catch((err) => {
      console.warn(`[main] could not write project snapshot: ${String(err)}`);
    });
  }

  /** Refresh snapshots for every agent terminal of a workspace, debounced
   *  across watcher bursts. The timer fires once; a missing workspace or a
   *  closing project skips silently. */
  private scheduleProjectSnapshot(workspaceId: string): void {
    const pending = this.projectSnapshotTimers.get(workspaceId);
    if (pending) clearTimeout(pending);
    this.projectSnapshotTimers.set(
      workspaceId,
      setTimeout(() => {
        this.projectSnapshotTimers.delete(workspaceId);
        if (this.disposed) return;
        const ws = this.workspaceById(workspaceId);
        const owner = ws ? this.projectOfWorkspace(workspaceId) : null;
        if (!ws || !owner || this.projectIsSwitching(owner.id)) return;
        for (const id of ws.terminalIds) {
          const inst = this.runtime.get(id);
          if (inst && inst.type === "agent" && !inst.closed) void this.writeProjectSnapshot(inst);
        }
      }, PROJECT_SNAPSHOT_DEBOUNCE_MS),
    );
  }

  // ------------------------------------------------------------ plan board --

  /** Send the current plan to the renderer. */
  private sendPlan(inst: AgentTerminalInstance, expected?: PtyRendererSendTarget | null): void {
    this.send("plan:update", { instanceId: inst.id, tasks: inst.plan }, expected);
  }

  /** Persist board/verdict handoff after a mutation. Skipped for transient
   *  terminals and mid-switch projects; the save itself is serialized. */
  private savePlanRoster(inst: AgentTerminalInstance): void {
    if (!inst.persist) return;
    const project = this.projectOfTerminal(inst.id);
    if (project && !this.projectIsSwitching(project.id)) this.saveTerminalRoster(project);
  }

  /** Callers supply current ownership already validated against the runtime. */
  private planOwnerFacts(inst: AgentTerminalInstance, project: ProjectState, workspace: WorkspaceState | null) {
    return {
      available: !this.disposed && !inst.closed && !inst.pty.hasExited
        && this.projects.get(project.id) === project && inst.projectId === project.id
        && project.terminalIds.has(inst.id) && !this.projectIsSwitching(project.id)
        && !this.terminalCloseRequests.has(inst) && !!workspace && workspace.terminalIds.has(inst.id)
        && inst.workspaceId === workspace.id && project.workspaces.get(workspace.id) === workspace
        && inst.cwd === workspace.root,
      primary: workspace?.primary === true, persistent: inst.persist, agent: inst.type === "agent",
      dispatchWorker: this.dispatchWorkers.has(inst.id), busy: inst.busy,
    };
  }

  private async applyPlanMessage(
    inst: AgentTerminalInstance,
    text: string,
    expected?: PtyRendererSendTarget | null,
  ): Promise<void> {
    if (!inst.busy) return;
    const tasks = await parsePlanTasks(
      text,
      this.workspaceOfTerminal(inst)?.root ?? null,
      (p) => this.canonicalPath(p),
    );
    if (tasks.length === 0) return;
    const previousPlan = inst.plan;
    inst.plan = mergePlanWithExternalTasks(tasks, previousPlan);
    // Do not reset touched or tool outcomes. The plan can arrive after
    // the first tool events, and their progress must count.
    reattachDispatchAssignments(
      inst.plan,
      [...this.dispatchRuns]
        .filter(([, entry]) => entry.ownerId === inst.id)
        .map(([workerId, entry]) => ({ workerId, taskText: entry.taskText })),
      previousPlan,
    );
    this.savePlanRoster(inst);
    this.sendPlan(inst, expected);
  }

  private async updatePlanProgress(
    inst: AgentTerminalInstance,
    path: string,
    expected?: PtyRendererSendTarget | null,
  ): Promise<void> {
    const workspace = this.workspaceOfTerminal(inst);
    if (workspace && markPlanProgress(inst.plan, await this.rel(path, workspace.root))) {
      this.savePlanRoster(inst);
      this.sendPlan(inst, expected);
    }
  }

  private finalizePlan(inst: AgentTerminalInstance, expected?: PtyRendererSendTarget | null): void {
    if (finalizePlanTasks(inst.plan, inst.touched, inst.toolOutcomes, inst.verify)) {
      this.savePlanRoster(inst);
      this.sendPlan(inst, expected);
    }
    const workspace = this.workspaceOfTerminal(inst);
    if (!workspace || workspace.primary) return;
    for (const owner of this.runtime.values()) {
      if (owner.closed || owner.projectId !== inst.projectId || owner === inst) continue;
      const tasks = owner.plan.filter(task => task.candidate?.comparisonId === workspace.comparisonId
        && task.dispatchResult?.workerId === inst.id);
      if (!finalizePlanTasks(tasks, inst.touched, inst.toolOutcomes, inst.verify, inst.id)) continue;
      this.savePlanRoster(owner);
      this.sendPlan(owner, expected);
    }
  }

  // ------------------------------------------------------ session search ----

  private searchSessionsSeq = 0;
  /** Aborts the in-flight worker search when a newer query arrives. */
  private searchAbort: AbortController | null = null;

  /**
   * Search past session files for the active project (core bundles). The
   * listing and the walk run in the session worker so the main process stays
   * responsive. Bounded to the 50 newest sessions and 50 total hits. History
   * search never spawns an agent. Worker and listing failures surface as
   * `error` (like content search) instead of a silent empty.
   */
  private async searchSessions(rawQuery: string): Promise<{ hits: SessionHit[]; error?: string }> {
    const project = this.project();
    const cwd = project?.cwd ?? null;
    // Bound the IPC/worker payload up front; the worker re-bounds defensively.
    const query = rawQuery.trim().slice(0, MAX_SESSION_SEARCH_QUERY);
    if (!project || !cwd || query.length < 2) return { hits: [] };
    const projectCwd = await this.canonicalPath(cwd);
    const key = await this.projectKeys.keyFor(projectCwd);
    const coreDir = join(this.coreSessionRoot(), key);
    const seq = ++this.searchSessionsSeq;
    const stale = (): boolean => seq !== this.searchSessionsSeq || this.disposed;
    this.searchAbort?.abort();
    const controller = new AbortController();
    this.searchAbort = controller;
    try {
      const result = await this.sessionFork.searchSessions({ query, coreDir, projectCwd }, { signal: controller.signal });
      if (stale()) return { hits: [] };
      if (!result.ok) {
        console.warn(`[main] session search failed: ${result.error}`);
        return { hits: [], error: result.error };
      }
      if (result.error) return { hits: result.hits, error: result.error };
      return { hits: result.hits };
    } catch (err) {
      // AbortError on newer queries or teardown; worker failures otherwise.
      // Search is best-effort: never reject into the IPC handler.
      if (stale() || (err instanceof Error && err.name === "AbortError")) return { hits: [] };
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[main] session search failed: ${message}`);
      return { hits: [], error: message };
    } finally {
      if (this.searchAbort === controller) this.searchAbort = null;
    }
  }

  /**
   * File search over the active project tree (Quick Open, explorer filter).
   * Scores the cached index; caps in quick-open.ts bound main-thread work and
   * the IPC payload. Each caller has its own cancellation lane.
   */
  private async searchProjectFiles(
    query: string,
    source: unknown,
  ): Promise<{ entries: Array<{ relPath: string; matches?: number[] }>; truncated?: boolean }> {
    const project = this.project();
    const workspace = project ? this.displayedWorkspace(project) : null;
    const cwd = workspace?.root;
    if (!project || !workspace || !cwd) return { entries: [] };
    const root = await this.canonicalPath(cwd);
    const { source: lane, seq } = this.fileSearchSeq.next(source);
    const stop = () => this.disposed || !this.fileSearchSeq.current(lane, seq)
      || this.project() !== project || this.displayedWorkspace(project) !== workspace || workspace.root !== cwd;
    // Score the cached inventory when there is one: only the first search of a
    // project pays for the walk, and a superseded query still returns nothing
    // rather than a partial result.
    const candidates = await this.pathIndex.candidates(root, stop);
    // Empty queries lead with this project's recent files (rankProjectPaths
    // drops recents that left the tree); scored queries ignore them.
    const recent = (this.preferences.recentFiles ?? [])
      .filter((file) => workspace.primary && file.projectId === project.id)
      .map((file) => file.relPath);
    const { entries, truncated } = await searchProjectFiles(root, query, { shouldStop: stop, candidates, recent });
    if (stop()) return { entries: [] };
    return truncated ? { entries, truncated: true } : { entries };
  }

  /**
   * Grep the active project tree. The pattern is validated before touching
   * the filesystem; the root always comes from main-side project state, so
   * the renderer cannot aim the search outside the project. Each caller has
   * its own cancellation lane.
   */
  private async searchProjectContent(
    pattern: unknown,
    source: unknown,
  ): Promise<{ hits: ContentHit[]; truncated?: boolean; error?: string }> {
    if (typeof pattern !== "string") return { hits: [], error: "pattern must be a string" };
    const unsafe = validateGrepPattern(pattern);
    if (unsafe) return { hits: [], error: unsafe };
    const project = this.project();
    const workspace = project ? this.displayedWorkspace(project) : null;
    const cwd = workspace?.root;
    if (!project || !workspace || !cwd) return { hits: [] };
    const root = await this.canonicalPath(cwd);
    const { source: lane, seq, signal } = this.contentSearchSeq.next(source);
    const stop = () => this.disposed || !this.contentSearchSeq.current(lane, seq)
      || this.project() !== project || this.displayedWorkspace(project) !== workspace || workspace.root !== cwd;
    const candidates = await this.pathIndex.candidates(root, stop);
    const { hits, truncated } = await searchProjectContent(root, pattern, { shouldStop: stop, signal, candidates });
    if (stop()) return { hits: [] };
    return truncated ? { hits, truncated: true } : { hits };
  }

  // ------------------------------------------------------------- dispatch --

  /** Normalize a task path to a comparable key (canonical absolute path). */
  private taskPathKey(p: string, root: string): Promise<string> {
    return this.canonicalPath(join(root, p));
  }

  /** Active Verify commands and other dispatch workers overlap this run's workspace. */
  private overlapInWorkspace(workspaceId: string, terminalId: string): boolean {
    for (const inst of this.verifyRuns.values()) {
      if (inst.workspaceId === workspaceId) return true;
    }
    for (const workerId of this.dispatchRuns.keys()) {
      if (workerId === terminalId) continue;
      if (this.runtime.get(workerId)?.workspaceId === workspaceId) return true;
    }
    return false;
  }

  private ownerDispatchCount(ownerId: string): number {
    let n = 0;
    for (const entry of this.dispatchRuns.values()) {
      if (entry.ownerId === ownerId) n++;
    }
    return n;
  }

  /** Canonical paths already claimed by this owner's live workers. */
  private async dispatchPathKeysInFlight(ownerId: string, root: string): Promise<Set<string>> {
    const used = new Set<string>();
    const owner = this.runtime.get(ownerId);
    if (!owner) return used;
    for (const [workerId, entry] of this.dispatchRuns) {
      if (entry.ownerId !== ownerId || this.runtime.get(workerId)?.workspaceId !== owner.workspaceId) continue;
      const task = findTaskByText(owner.plan, entry.taskText);
      if (!task) continue;
      for (const p of task.paths) used.add(await this.taskPathKey(p, root));
    }
    // Unified claims (Phase 4): live subagent runs hold path claims on the
    // same tree, so dispatch refuses overlapping rows exactly like it does
    // for dispatch workers. Claims anchor at their own cwd (subdirectory
    // terminals key identically through the shared anchor rule).
    for (const claim of this.subagents.claimsForOwner(ownerId)) {
      const anchored = anchorClaimPath(claim.cwd, claim.path, root);
      used.add(await this.taskPathKey(anchored.rel, anchored.root));
    }
    return used;
  }

  /** Live workers plus the jobs about to start. Briefings list sibling claims. */
  private dispatchJobsForBriefing(
    owner: AgentTerminalInstance,
    extra: Array<{ task: PlanTask; id: string }>,
  ): Array<{ task: PlanTask; id: string }> {
    const jobs: Array<{ task: PlanTask; id: string }> = [];
    const seen = new Set<string>();
    for (const [id, entry] of this.dispatchRuns) {
      if (entry.ownerId !== owner.id || this.runtime.get(id)?.workspaceId !== owner.workspaceId) continue;
      const task = findTaskByText(owner.plan, entry.taskText);
      if (!task) continue;
      jobs.push({ task, id });
      seen.add(id);
    }
    for (const job of extra) {
      if (seen.has(job.id)) continue;
      jobs.push(job);
    }
    return jobs;
  }

  /**
   * Live traversal of pending scheduled plan tasks across agent owners, for
   * the schedule tick. Lazy: mid-tick interleaving matches the inline loop.
   */
  private *agentScheduleTasks(): Generator<ScheduleTickTask> {
    for (const project of this.projects.values()) {
      for (const id of project.terminalIds) {
        const inst = this.runtime.get(id);
        if (!inst || inst.type !== "agent" || inst.closed) continue;
        for (const task of inst.plan) {
          if (task.state !== "pending") continue;
          const spec = parseScheduleMarker(task.text);
          if (!spec) continue;
          yield { ownerId: inst.id, text: task.text, spec, isBusy: () => inst.busy };
        }
      }
    }
  }

  private async dispatchRun(
    ownerId: string,
    taskText?: string,
    model?: string,
  ): Promise<{ ok: boolean; error?: string; dispatched?: number }> {
    if (this.dispatchPreparations.has(ownerId)) return { ok: false, error: "A dispatch is already preparing for this Plan Board." };
    this.dispatchPreparations.add(ownerId);
    try {
      return await this.dispatchPreparedRun(ownerId, taskText, model);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      this.dispatchPreparations.delete(ownerId);
    }
  }

  private async dispatchPreparedRun(
    ownerId: string,
    taskText: string | undefined,
    model: string | undefined,
  ): Promise<{ ok: boolean; error?: string; dispatched?: number }> {
    const owner = this.runtime.get(ownerId);
    if (!owner || owner.type !== "agent") return { ok: false, error: "terminal not found" };
    let ipcModel: string | undefined;
    if (model !== undefined) {
      const next = model.trim();
      if (next && next !== "inherit") {
        const usable = this.usableAgentModel(next);
        if (!usable) return { ok: false, error: "model must be provider/id" };
        ipcModel = usable;
      } else {
        ipcModel = "inherit";
      }
    }
    const dispatchOwnerId = this.projectOfTerminal(ownerId)?.id;
    if (this.disposed || this.projectIsSwitching(dispatchOwnerId)) return { ok: false, error: "the project is changing" };
    const rendererTarget = this.captureRendererSendTarget();
    if (owner.plan.length === 0) return { ok: false, error: "the plan board is empty — run /plan first" };
    const namedTask = taskText === undefined ? undefined : owner.plan.find((entry) => entry.text === taskText);
    if (taskText === undefined) {
      const isolated = owner.plan.filter((entry) => entry.candidate && !entry.workerId && entry.state !== "active" && entry.state !== "done");
      let dispatched = 0;
      let error: string | undefined;
      for (const task of isolated) {
        const result = await this.dispatchPreparedRun(ownerId, task.text, model);
        dispatched += result.dispatched ?? 0;
        error = result.error ?? error;
      }
      if (isolated.length) {
        if (owner.plan.some((entry) => !entry.candidate && !entry.workerId && entry.state !== "active" && entry.state !== "done")) {
          // Isolated attempts above are now active or remain explicitly fenced
          // by their candidate provenance; shared selection excludes them.
          const result = await this.dispatchSharedPreparedRun(ownerId, taskText, ipcModel);
          dispatched += result.dispatched ?? 0;
          error = result.error ?? error;
        }
        return dispatched ? { ok: true, dispatched } : { ok: false, error: error ?? "no dispatch worker started" };
      }
    }
    if (namedTask?.candidate) {
      if (isReviewTask(namedTask)) return { ok: false, error: "Use a file-scoped task for a read-only review worker." };
      if (this.ownerDispatchCount(ownerId) >= MAX_DISPATCH_WORKERS) return { ok: false, error: "All task workers are busy." };
      const task = owner.plan.find((entry) => entry.text === taskText);
      if (!task || task.state === "active" || task.state === "done" || task.workerId) return { ok: false, error: "The task is no longer pending." };
      const manager = this.projectOfTerminal(ownerId)?.worldlines;
      if (!manager) return { ok: false, error: "Isolated task sessions are unavailable." };
      const original = structuredClone(task);
      const project = this.projectOfTerminal(ownerId)!;
      const workspace = this.workspaceOfTerminal(owner);
      const plan = owner.plan;
      const projectGeneration = project.activationGeneration;
      const canonicalRoot = project.canonicalRoot;
      const projectRoot = project.cwd;
      const ownerGeneration = owner.generation;
      const ownerModel = owner.model;
      const ownerThinkingLevel = owner.thinkingLevel;
      const workspaceGeneration = workspace?.generation;
      const workspaceRoot = workspace?.root;
      const startupAssignment: { workerId: string | null; snapshot: PlanTask | null } = { workerId: null, snapshot: null };
      const assertIndependentCurrent = (): void => {
        const settled = startupAssignment.workerId !== null && task.workerId === undefined && task.claimed === undefined
          && task.dispatchResult?.workerId === startupAssignment.workerId;
        const snapshot = startupAssignment.snapshot ?? original;
        const executionTask = settled ? { ...task, state: snapshot.state, workerId: snapshot.workerId,
          claimed: snapshot.claimed, dispatchResult: snapshot.dispatchResult } : task;
        if (this.runtime.get(ownerId) !== owner || this.projectOfTerminal(ownerId) !== project
          || this.projects.get(project.id) !== project || project.activationGeneration !== projectGeneration
          || project.canonicalRoot !== canonicalRoot || project.cwd !== projectRoot || owner.generation !== ownerGeneration
          || owner.model !== ownerModel || owner.thinkingLevel !== ownerThinkingLevel
          || this.workspaceOfTerminal(owner) !== workspace || workspace?.generation !== workspaceGeneration
          || workspace?.root !== workspaceRoot || owner.cwd !== workspaceRoot || owner.plan !== plan
          || plan.filter((entry) => entry.text === original.text).length !== 1
          || plan.find((entry) => entry.text === original.text) !== task
          || !samePlanTaskSnapshot(executionTask, snapshot)
          || (rendererTarget !== null && !isPtyRendererSendTargetCurrent(this.captureRendererSendTarget(), rendererTarget))) {
          throw new Error("The Plan Board context has changed.");
        }
        const ownerError = planOwnerError(this.planOwnerFacts(owner, project, workspace));
        if (ownerError) throw new Error(ownerError);
      };
      assertIndependentCurrent();
      const workerModel = dispatchWorkerModel(task, ipcModel);
      const result = await manager.createIndependentSession({
        model: workerModel ?? owner.model, thinkingLevel: owner.thinkingLevel,
        initialTask: task.text, assertCurrent: assertIndependentCurrent,
        beforeSpawn: (id, candidate) => {
          assertIndependentCurrent();
          startupAssignment.workerId = id;
          this.dispatchWorkers.set(id, task.text);
          this.dispatchRuns.set(id, { ownerId, taskText: task.text });
          task.workerId = id;
          task.claimed = [];
          task.candidate = candidate;
          delete task.dispatchResult;
          task.state = "active";
          startupAssignment.snapshot = structuredClone(task);
          this.savePlanRoster(owner);
        },
      });
      if (!result.ok) {
        const { workerId, snapshot } = startupAssignment;
        if (workerId) {
          const assignment = this.dispatchRuns.get(workerId);
          if (!assignment || (assignment.ownerId === ownerId && assignment.taskText === original.text)) {
            if (this.dispatchWorkers.get(workerId) === original.text) this.dispatchWorkers.delete(workerId);
            if (assignment) this.dispatchRuns.delete(workerId);
          }
          for (const row of new Set([task, ...owner.plan])) {
            if (row.workerId !== workerId) continue;
            delete row.workerId;
            delete row.claimed;
            if (row.state === "active") row.state = original.state;
            if (JSON.stringify(row.candidate) === JSON.stringify(snapshot?.candidate)) {
              if (original.candidate) row.candidate = { ...original.candidate };
              else delete row.candidate;
            }
            if (row.dispatchResult === undefined && original.dispatchResult) row.dispatchResult = { ...original.dispatchResult };
          }
        }
        if (this.runtime.get(ownerId) === owner && this.projects.get(project.id) === project
          && project.terminalIds.has(ownerId)) {
          this.savePlanRoster(owner);
          this.sendPlan(owner, rendererTarget);
        }
        return { ok: false, error: result.error ?? "The isolated task could not start." };
      }
      this.sendPlan(owner, rendererTarget);
      return { ok: true, dispatched: 1 };
    }
    return this.dispatchSharedPreparedRun(ownerId, taskText, ipcModel);
  }

  private async dispatchSharedPreparedRun(
    ownerId: string, taskText: string | undefined, ipcModel: string | undefined,
  ): Promise<{ ok: boolean; error?: string; dispatched?: number }> {
    const owner = this.runtime.get(ownerId);
    if (!owner || owner.type !== "agent") return { ok: false, error: "terminal not found" };
    const ownerWs = this.workspaceOfTerminal(owner);
    const rendererTarget = this.captureRendererSendTarget();
    for (const [workerId, entry] of this.dispatchRuns) {
      if (entry.ownerId === ownerId || this.runtime.get(workerId)?.workspaceId !== ownerWs?.id) continue;
      const running = this.runtime.get(entry.ownerId);
      if (running && ownerWs && running.workspaceId === ownerWs.id) {
        return { ok: false, error: "a dispatch is already running" };
      }
    }
    const dispatchRoot = ownerWs?.root ?? owner.cwd;
    const inFlightPathKeys = await this.dispatchPathKeysInFlight(owner.id, dispatchRoot);
    const picked = await pickDispatchTasks({
      plan: owner.plan.filter((entry) => !entry.candidate),
      remainingSlots: MAX_DISPATCH_WORKERS - this.ownerDispatchCount(owner.id),
      inFlightPathKeys,
      pathKey: (p) => this.taskPathKey(p, dispatchRoot),
      taskText,
    });
    if (picked.error) return { ok: false, error: picked.error };
    const chosen = picked.tasks;
    for (const task of chosen.filter(isReviewTask)) {
      for (const path of task.paths) {
        const managed = await this.managedPath(resolve(dispatchRoot, path), owner.workspaceId);
        if (!managed || !(await stat(managed.path).catch(() => null))?.isFile()) {
          return { ok: false, error: `Review needs existing project files: ${path}` };
        }
      }
    }
    const alreadyDispatching = this.ownerDispatchCount(ownerId) > 0;
    if (owner.busy && !alreadyDispatching) owner.pty.write("\x03"); // the workers replace the owner's run
    // Hold a real write lease across the flush so the editor saves go through as a genuine
    // holder (file:flush-save admits only the current holder).
    if (ownerWs) {
      const dispatchWriter = `dispatch:${ownerId}`;
      const dispatchLease = await this.acquireWriteLease(ownerWs.id, dispatchWriter, 5000);
      if (!dispatchLease.ok) return { ok: false, error: dispatchLease.error ?? "the workspace is busy" };
      try {
        const flush = await this.flushDirtyModels(dispatchWriter, ownerWs.id, 5000, rendererTarget);
        if (!flush.ok) return { ok: false, error: "could not save editor changes" };
      } finally {
        this.releaseWriteLease(ownerWs.id, dispatchWriter);
      }
    }
    // The pick and flush above await: re-verify the project did not start
    // closing before spawning workers into it.
    if (this.disposed || this.projectIsSwitching(this.projectOfTerminal(ownerId)?.id)) {
      return { ok: false, error: "the project is changing" };
    }
    const jobs = chosen.map((task) => ({ task, id: this.allocateTerminalId() }));
    try {
      this.ensureEventsDir();
      const briefingJobs = this.dispatchJobsForBriefing(owner, jobs);
      for (const job of jobs) {
        await this.writeDispatchBriefing(job.id, job.task, briefingJobs);
        await this.writeDispatchStartupControl(job.id, job.task.text);
      }
    } catch (err) {
      for (const job of jobs) {
        await Promise.all([this.clearMailbox(job.id), this.removeDispatchStartupControl(job.id)]);
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    let dispatched = 0;
    let startError: string | undefined;
    for (const job of jobs) {
      let worker: AgentTerminalInstance | undefined;
      try {
        const workerModel = dispatchWorkerModel(job.task, ipcModel);
        worker = await this.createTerminal(undefined, {
          type: "agent",
          engine: "core",
          projectId: owner.projectId ?? undefined,
          workspaceId: owner.workspaceId,
          id: job.id,
          fromTerminalId: ownerId,
          readOnly: isReviewTask(job.task),
          ...(workerModel ? { model: workerModel } : {}),
        });
        if (this.runtime.get(worker.id) !== worker || worker.closed || worker.pty.hasExited) throw new Error("The dispatch worker exited before assignment.");
        this.dispatchWorkers.set(worker.id, job.task.text);
        this.dispatchRuns.set(worker.id, { ownerId, taskText: job.task.text });
        this.runtime.subscribe(worker.id, dispatchViewerId(ownerId));
        job.task.workerId = worker.id;
        job.task.claimed = [...job.task.paths];
        job.task.state = "active";
        dispatched++;
      } catch (err) {
        startError = err instanceof Error ? err.message : String(err);
        if (worker && this.runtime.get(worker.id) === worker) this.closeTerminal(worker.id);
        await Promise.all([this.clearMailbox(job.id), this.removeDispatchStartupControl(job.id)]);
        console.warn(`[main] dispatch worker failed: ${(err as Error).message}`);
      }
    }
    if (dispatched === 0) {
      for (const job of jobs) {
        await Promise.all([this.clearMailbox(job.id), this.removeDispatchStartupControl(job.id)]);
      }
      return { ok: false, error: startError ?? "no dispatch worker started" };
    }
    this.sendPlan(owner, rendererTarget);
    return { ok: true, dispatched };
  }

  private static readonly MAX_MAILBOX_BYTES = 4 * 1024;
  private static readonly MAX_MAILBOX_NOTES = 20;

  /** True when this terminal's bridge reads a Worldline events directory. */
  private isWorldlineTerminal(terminalId: string): boolean {
    return !!this.projectOfTerminal(terminalId)?.worldlines?.eventsDirOf(terminalId);
  }

  /** Primary events-dir mailbox path. Worldline terminals have no mailbox. */
  private mailboxFile(terminalId: string): string | null {
    if (this.isWorldlineTerminal(terminalId)) return null;
    return join(this.eventsDir, `mailbox-${terminalId}.md`);
  }

  private async writeDispatchBriefing(workerId: string, assigned: PlanTask, jobs: Array<{ task: PlanTask; id: string }>): Promise<void> {
    let briefing = formatDispatchBriefing(workerId, assigned, jobs);
    if (briefing.length > TerminaApp.MAX_MAILBOX_BYTES) {
      briefing = briefing.slice(0, TerminaApp.MAX_MAILBOX_BYTES) + "\n…";
    }
    this.dispatchMailbox.set(workerId, [briefing]);
    await this.flushMailbox(workerId);
  }

  private async writeDispatchStartupControl(workerId: string, taskText: string): Promise<void> {
    const control = { opId: randomUUID(), action: "structured", content: [{ type: "text", text: taskText }] };
    this.ensureEventsDir();
    const binding = this.eventsDirBinding;
    if (!binding) throw new Error("events directory is not bound");
    await writeBoundOwnedFile({
      root: this.eventsDir,
      rootIdentity: binding,
      components: [`startup-control-${workerId}.json`],
      parentIdentity: binding,
      content: Buffer.from(JSON.stringify(control)),
      mode: 0o600,
      maxBytes: 64 * 1024,
    });
  }

  private async removeDispatchStartupControl(workerId: string): Promise<void> {
    await this.removeEventsLeaf(`startup-control-${workerId}.json`);
  }

  /** Remove one launch-private events leaf using the current root binding. */
  private async removeEventsLeaf(name: string): Promise<void> {
    const root = this.eventsDirBinding;
    if (!root) return;
    await this.removeBoundEventLeaf(this.eventsDir, root, name);
  }

  /** Remove one recorded prompt payload through the matching events binding. */
  private async removePromptPayload(eventsDir: string, fileName: string): Promise<void> {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(fileName)) return;
    const requested = resolve(eventsDir);
    let binding: PromotionFsIdentity | null = null;
    if (requested === resolve(this.eventsDir)) {
      binding = this.eventsDirBinding;
    } else {
      for (const inst of this.runtime.values()) {
        if (resolve(this.eventsDirOf(inst)) !== requested) continue;
        binding = this.eventsBindingOf(inst);
        break;
      }
    }
    if (!binding) return;
    await this.removeBoundEventLeaf(eventsDir, binding, fileName);
  }

  /** Remove leftover dispatch control and mailbox files. The events
   *  directory persists across launches, and terminal ids restart at
   *  term-1, so a stale control would submit the old task. */
  private async cleanupStaleDispatchFiles(): Promise<void> {
    if (!this.eventsDirProvenanceTrusted) return;
    const root = this.eventsDirBinding;
    if (!root) return;
    let entries: Array<{ name: string; identity: PromotionFsIdentity; kind: "directory" | "file" | "symlink" | "other" }> = [];
    try {
      entries = await boundPromotionListEntries({ root: this.eventsDir, rootIdentity: root });
    } catch {
      return;
    }
    for (const entry of entries) {
      const { name } = entry;
      if (
        name === "startup-control.json" ||
        name.startsWith("mailbox-term-") ||
        name.startsWith("startup-control-term-") ||
        isSubagentManagedFile(name) ||
        name.startsWith("image-term-") ||
        name.startsWith("images-term-") ||
        name.startsWith("images-claim-term-") ||
        name.startsWith("images-owner-term-") ||
        name.startsWith("images-tx-term-")
      ) {
        if (entry.kind === "file" || entry.kind === "symlink") {
          await this.removeBoundEventLeaf(this.eventsDir, root, name, entry.identity);
        }
      }
    }
  }

  private dispatchGroupIds(ownerId: string): string[] {
    const ids = new Set<string>([ownerId]);
    for (const [workerId, entry] of this.dispatchRuns) {
      if (entry.ownerId === ownerId) ids.add(workerId);
    }
    return [...ids];
  }

  private ensureEventsDir(): void {
    if (this.eventsDirReady && this.eventsDirBinding) return;
    throw new Error("events directory is not bound");
  }

  /** Bind the launch-persistent events root before any scratch cleanup. */
  private async prepareEventsDir(): Promise<void> {
    const parentPath = dirname(resolve(this.eventsDir));
    const parentInfo = await lstat(parentPath, { bigint: true });
    if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) throw new Error("events parent is not a real directory");
    const parentIdentity = await boundPromotionOpenDirectory({
      path: parentPath,
      expectedIdentity: { dev: String(parentInfo.dev), ino: String(parentInfo.ino) },
    });
    const eventsName = basename(resolve(this.eventsDir));
    if (!eventsName || eventsName === "." || eventsName === ".." || eventsName.includes("/") || eventsName.includes("\\")) {
      throw new Error("events directory name is invalid");
    }
    let currentIdentity: PromotionFsIdentity | undefined;
    try {
      const currentInfo = await lstat(this.eventsDir, { bigint: true });
      if (!currentInfo.isDirectory() || currentInfo.isSymbolicLink()) throw new Error("events directory is not a real directory");
      currentIdentity = { dev: String(currentInfo.dev), ino: String(currentInfo.ino) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let prior: PromotionFsIdentity | null = null;
    try {
      const raw = JSON.parse(await readFile(this.eventsDirAnchorPath, "utf8")) as Record<string, unknown>;
      const path = raw.path;
      const dev = raw.dev;
      const ino = raw.ino;
      if (path === resolve(this.eventsDir) && typeof dev === "string" && /^\d+$/.test(dev) && typeof ino === "string" && /^\d+$/.test(ino)) {
        prior = { dev, ino };
      }
    } catch {
      /* A missing/corrupt anchor makes prior-launch cleanup untrusted. */
    }
    let binding: PromotionFsIdentity;
    let trusted = false;
    if (prior) {
      try {
        binding = await boundPromotionOpenDirectory({ path: this.eventsDir, expectedIdentity: prior });
        trusted = binding.dev === prior.dev && binding.ino === prior.ino;
      } catch {
        // Rebind the current root for this launch, but do not touch scratch
        // from the prior root after an ancestor/root replacement.
        if (!currentIdentity) {
          binding = await boundPromotionEnsureDirectory({
            path: this.eventsDir,
            trustedParent: { path: parentPath, identity: parentIdentity, name: eventsName },
          });
        } else {
          binding = await boundPromotionEnsureDirectory({
            path: this.eventsDir,
            expectedIdentity: currentIdentity,
            trustedParent: { path: parentPath, identity: parentIdentity, name: eventsName },
          });
        }
      }
    } else {
      binding = currentIdentity
        ? await boundPromotionEnsureDirectory({
          path: this.eventsDir,
          expectedIdentity: currentIdentity,
          trustedParent: { path: parentPath, identity: parentIdentity, name: eventsName },
        })
        : await boundPromotionEnsureDirectory({
          path: this.eventsDir,
          trustedParent: { path: parentPath, identity: parentIdentity, name: eventsName },
        });
    }
    this.eventsDirBinding = binding;
    this.eventsDirProvenanceTrusted = trusted;
    this.eventsDirReady = true;
    const anchorParentPath = dirname(this.eventsDirAnchorPath);
    const anchorParentInfo = await lstat(anchorParentPath, { bigint: true });
    if (!anchorParentInfo.isDirectory() || anchorParentInfo.isSymbolicLink()) throw new Error("events anchor parent is not a real directory");
    const anchorParent = await boundPromotionOpenDirectory({
      path: anchorParentPath,
      expectedIdentity: { dev: String(anchorParentInfo.dev), ino: String(anchorParentInfo.ino) },
    });
    await writeBoundOwnedFile({
      root: anchorParentPath,
      rootIdentity: anchorParent,
      components: [basename(this.eventsDirAnchorPath)],
      parentIdentity: anchorParent,
      content: Buffer.from(JSON.stringify({ path: resolve(this.eventsDir), dev: binding.dev, ino: binding.ino, type: "directory" })),
      mode: 0o600,
      maxBytes: 16 * 1024,
    });
    if (!trusted) return;
    try {
      const workspace = await bindOwnedDirectory(this.sessionWorkspaceDir, binding);
      await removeBoundOwnedDirectory({ binding: workspace });
    } catch (error) {
      // Missing scratch is normal.  Identity/type/ancestor failures retain
      // the path and keep the main process moving without path recursion.
      console.warn(`[main] session workspace cleanup retained ${this.sessionWorkspaceDir}: ${String(error)}`);
    }

    // Ensure the worker never has to perform a first-create pathname mkdir.
    // If prior provenance was untrusted or the fixed name was retained, use a
    // fresh native-owned leaf and pass that exact path to the session worker.
    try {
      await boundPromotionEnsureDirectory({
        path: this.sessionWorkspaceDir,
        trustedParent: { path: this.eventsDir, identity: binding, name: basename(this.sessionWorkspaceDir) },
      });
    } catch {
      const workspace = await createOwnedDirectory(this.eventsDir, binding, "session-workspace-");
      this.sessionWorkspaceDir = workspace.path;
    }
  }

  private appendMailboxNote(terminalId: string, note: string): void {
    if (this.isWorldlineTerminal(terminalId)) return;
    const notes = this.dispatchMailbox.get(terminalId) ?? [];
    notes.push(note);
    while (notes.length > TerminaApp.MAX_MAILBOX_NOTES) notes.shift();
    this.dispatchMailbox.set(terminalId, notes);
    void this.flushMailbox(terminalId);
  }

  private async flushMailbox(terminalId: string): Promise<void> {
    const path = this.mailboxFile(terminalId);
    if (!path) return;
    const notes = this.dispatchMailbox.get(terminalId) ?? [];
    try {
      if (notes.length === 0) {
        await this.removeEventsLeaf(basename(path));
        return;
      }
      let body = notes.join("\n\n---\n\n");
      while (body.length > TerminaApp.MAX_MAILBOX_BYTES && notes.length > 1) {
        notes.shift();
        body = notes.join("\n\n---\n\n");
      }
      if (body.length > TerminaApp.MAX_MAILBOX_BYTES) body = body.slice(0, TerminaApp.MAX_MAILBOX_BYTES) + "\n…";
      this.ensureEventsDir();
      const binding = this.eventsDirBinding;
      if (!binding) throw new Error("events directory is not bound");
      await writeBoundOwnedFile({
        root: this.eventsDir,
        rootIdentity: binding,
        components: [basename(path)],
        parentIdentity: binding,
        content: Buffer.from(body, "utf8"),
        mode: 0o600,
        maxBytes: TerminaApp.MAX_MAILBOX_BYTES + 64,
      });
    } catch (err) {
      console.warn(`[main] could not write mailbox context: ${(err as Error).message}`);
    }
  }

  private clearMailbox(terminalId: string): Promise<void> {
    if (!this.dispatchMailbox.has(terminalId)) return Promise.resolve();
    this.dispatchMailbox.delete(terminalId);
    const path = this.mailboxFile(terminalId);
    return path ? this.removeEventsLeaf(basename(path)) : Promise.resolve();
  }

  private writeDispatchSettleNote(worker: AgentTerminalInstance, status: NonNullable<PlanTask["dispatchResult"]>["outcome"], startError?: string): void {
    const dispatch = this.dispatchRuns.get(worker.id);
    if (!dispatch) return;
    const touched = [...worker.touched].map((p) => `\`${p}\``).join(", ");
    const note = [
      `## Sibling ${status} (\`${worker.id}\`)`,
      "",
      `Task: ${dispatch.taskText}`,
      `Status: ${status}`,
      ...(startError ? [`Start rejected: ${startError}`] : []),
      touched ? `Touched: ${touched}` : "Touched: none",
    ].join("\n");
    for (const id of this.dispatchGroupIds(dispatch.ownerId)) {
      if (id === worker.id) continue;
      this.appendMailboxNote(id, note);
    }
  }

  /** Native notification for a settled dispatch task, when the user opted in. */
  private noteDispatchTaskDone(
    worker: AgentTerminalInstance,
    owner: AgentTerminalInstance | undefined,
    task: PlanTask | undefined,
    taskText: string,
    outcome: NonNullable<PlanTask["dispatchResult"]>["outcome"],
  ): void {
    if (outcome !== "completed" && outcome !== "failed") return;
    if (worker.closed || this.disposed) return;
    const target = owner ?? worker;
    this.attentionNotifier.noteTaskDone(this.attentionSource(target.id), task?.text ?? taskText, outcome);
    this.companionServer?.notifyChange();
  }

  /** Copy a finished worker's files and baselines into the owner's review. */
  private collectWorker(
    worker: AgentTerminalInstance,
    owner: AgentTerminalInstance,
    expected?: PtyRendererSendTarget | null,
  ): void {
    if (worker.workspaceId !== owner.workspaceId) return;
    let changed = false;
    for (const [p, f] of worker.modified) {
      if (!owner.modified.has(p)) {
        this.setBounded(owner.modified, p, f, TerminaApp.MAX_MODIFIED_FILES);
        changed = true;
      }
    }
    for (const [p, state] of worker.reviewStates) this.setBounded(owner.reviewStates, p, state, TerminaApp.MAX_MODIFIED_FILES);
    for (const [p, b] of worker.baselines) {
      if (!owner.baselines.has(p)) {
        this.setBaseline(owner, p, b, worker.baselineStates.has(p) ? worker.baselineStates.get(p) : undefined);
      }
    }
    if (changed) this.send("modified:list", { instanceId: owner.id, files: [...owner.modified.values()] }, expected);
  }

  // ----------------------------------------------------------------- mine ----

  /** Mark a file as the user's own (or clear the mark). */
  private setMineFile(path: string, mine: boolean, owner: unknown): Promise<void> {
    const target = this.projectWorkspace(owner);
    const project = target?.project ?? null;
    const workspace = target?.workspace ?? null;
    if (typeof path !== "string" || typeof mine !== "boolean") return Promise.reject(new Error("invalid Mine update"));
    if (!project || !workspace || !workspace.primary || this.disposed || this.projectIsSwitching(project.id)) return Promise.reject(new Error("project is not available"));
    const commit = project.mineCommit.catch(() => undefined).then(async () => {
      const managed = await this.managedPath(path, workspace.id, true);
      if (!managed || managed.workspace.id !== workspace.id) throw new Error("path is outside the project workspace");
      const blocked = this.assertWorkspaceWritable(managed.workspace.id);
      if (blocked) throw new Error(blocked);
      const p = managed.path;
      const wasMine = project.mineFiles.has(p);
      if (wasMine === mine) return;
      if (mine) {
        if (project.mineFiles.size >= TerminaApp.MAX_MINE_FILES) throw new Error("too many Mine files");
        project.mineFiles.add(p);
      } else {
        project.mineFiles.delete(p);
      }
      try {
        await this.saveMineFiles(project);
        await this.writeMineContext(project);
      } catch (err) {
        if (wasMine) project.mineFiles.add(p);
        else project.mineFiles.delete(p);
        await this.saveMineFiles(project).catch(() => undefined);
        await this.writeMineContext(project).catch(() => undefined);
        throw err;
      }
    });
    project.mineCommit = commit;
    return commit;
  }

  /** Publish machine-only Mine policy for each terminal's mutation tools. */
  private async writeMineContext(project: ProjectState): Promise<void> {
    const agents = [...this.runtime.values()].filter((inst) => inst.type === "agent" && this.projectOfTerminal(inst.id) === project);
    const content = Buffer.from(JSON.stringify([...project.mineFiles].sort()));
    const writes = await Promise.allSettled(
      agents.map(async (inst) => {
        await this.removeEventLeaf(inst, `mine-${inst.id}.md`);
        if (project.mineFiles.size === 0) {
          await this.removeEventLeaf(inst, `mine-${inst.id}.json`);
          return;
        }
        await this.writeEventLeaf(inst, `mine-${inst.id}.json`, content, 64 * 1024);
      }),
    );
    const failed = writes.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  /** Clear the marks and their context files (project switch). The saved
   *  marks stay in their file: revisiting the project restores them. */
  private async clearMineFiles(project: ProjectState): Promise<void> {
    project.mineFiles.clear();
    const agents = [...this.runtime.values()].filter((inst) => inst.type === "agent" && this.projectOfTerminal(inst.id) === project);
    await Promise.all(
      agents.flatMap((inst) => [
        this.removeEventLeaf(inst, `mine-${inst.id}.md`),
        this.removeEventLeaf(inst, `mine-${inst.id}.json`),
      ]),
    );
  }

  /** The persisted marks file for one project. */
  private async mineFilePath(project: ProjectState): Promise<string> {
    const cwd = await this.canonicalPath(project.cwd);
    return join(this.eventsDir, `mine-${await this.projectKeys.keyFor(cwd)}.json`);
  }

  /** Load the marks saved for one project (restart persistence). */
  private async loadMineFiles(project: ProjectState): Promise<void> {
    try {
      const raw = await readFile(await this.mineFilePath(project), "utf8");
      const list = JSON.parse(raw) as string[];
      if (Array.isArray(list)) {
        for (const p of list) {
          if (project.mineFiles.size >= TerminaApp.MAX_MINE_FILES) break;
          if (typeof p !== "string") continue;
          const workspace = this.primaryWorkspace(project);
          const managed = workspace ? await this.managedPath(p, workspace.id, true) : null;
          if (managed && managed.workspace.id === workspace?.id) project.mineFiles.add(managed.path);
        }
      }
    } catch {
      /* no marks saved yet */
    }
  }

  /** Save the marks so a restart restores the ownership. */
  private async saveMineFiles(project: ProjectState): Promise<void> {
    const root = this.eventsDirBinding;
    if (!root) throw new Error("events directory is not bound");
    await writeBoundOwnedFile({
      root: this.eventsDir,
      rootIdentity: root,
      components: [basename(await this.mineFilePath(project))],
      parentIdentity: root,
      content: Buffer.from(JSON.stringify([...project.mineFiles])),
      mode: 0o600,
      maxBytes: 256 * 1024,
    });
  }

  // --------------------------------------------------------- user edits ----

  /** Record a change the user made. Keep the FIRST prev so the context file
   *  shows the net change, not the last step. A later prev replaces an
   *  undefined one (the first change of a file has no cached prev). The
   *  stored content is capped: the context file never shows more than 4 KB. */
  private recordUserEdit(ws: WorkspaceState, edit: UserEdit): void {
    const edits = this.userEditsOf(ws);
    // Keep prev undefined when absent: an empty string would render an empty
    // "before" block instead of no block at all.
    const capped = { ...edit, prev: edit.prev === undefined ? undefined : this.snippet(edit.prev), content: this.snippet(edit.content) };
    const existing = edits.get(capped.path);
    if (existing) {
      // Preserve the first known pre-edit state so the injected context shows
      // the user's net change across an idle editing burst.
      if (existing.prev === undefined && capped.prev !== undefined) existing.prev = capped.prev;
      existing.content = capped.content;
      existing.at = capped.at;
    } else {
      edits.set(capped.path, capped);
      evictOldest(edits, TerminaApp.USER_EDITS_MAX);
    }
    this.scheduleUserEditsWrite();
  }

  /** Debounce the context write so a burst of edits writes once. */
  private scheduleUserEditsWrite(): void {
    if (this.userEditsWriteTimer) clearTimeout(this.userEditsWriteTimer);
    this.userEditsWriteTimer = setTimeout(() => {
      this.userEditsWriteTimer = null;
      this.writeUserEditsContext();
    }, 300);
  }

  /** Write the edits context file for every agent terminal. */
  private async writeUserEditsContext(): Promise<void> {
    if (this.userEditsByWorkspace.size === 0) return;
    const writes: Promise<void>[] = [];
    for (const inst of this.runtime.values()) {
      if (inst.type !== "agent") continue;
      const ws = this.workspaceOfTerminal(inst);
      if (!ws) continue;
      const edits = this.userEditsOf(ws);
      if (edits.size === 0) continue;
      const md = this.buildUserEditsMarkdown(edits);
      writes.push(this.writeEventLeaf(inst, `edits-${inst.id}.md`, Buffer.from(md), 16 * 1024).catch((err) => {
        console.warn(`[main] could not write edits context: ${(err as Error).message}`);
      }));
    }
    await Promise.all(writes);
  }

  /** Build the context markdown: one section per file with before/after. */
  private buildUserEditsMarkdown(edits: Map<string, UserEdit>): string {
    // The whole context must stay small: it is injected into the model's
    // context on every turn. Drop the OLDEST edits beyond the cap (the map
    // iterates in insertion order).
    const MAX_CONTEXT_BYTES = 16 * 1024;
    const out: string[] = [];
    out.push("## Your edits");
    out.push("");
    // Informational only. Do not tell the model to stop or ask. Mine and
    // dispatch mailbox carry the real do-not-touch rules in other files.
    out.push("These files changed after the last agent run. Snippets are partial. Read a listed file when you need more than the snippet.");
    let size = out.join("\n").length;
    for (const edit of edits.values()) {
      const block: string[] = [];
      block.push("", `- \`${edit.relPath}\` (${edit.status})`);
      if (edit.status === "modified" && edit.prev !== undefined) {
        block.push("", "  before:", "  ```text");
        for (const line of this.snippet(edit.prev).split("\n")) block.push("  " + line);
        block.push("  ```");
      }
      block.push("", "  after:", "  ```text");
      for (const line of this.snippet(edit.content).split("\n")) block.push("  " + line);
      block.push("  ```");
      const blockText = block.join("\n");
      if (size + blockText.length > MAX_CONTEXT_BYTES) break;
      size += blockText.length;
      out.push(blockText);
    }
    return out.join("\n");
  }

  /** Cap the snippet: 30 lines and 4000 chars keep the context file small. */
  private snippet(content: string): string {
    const out = content.split("\n").slice(0, 30).join("\n");
    return out.length > 4000 ? out.slice(0, 4000) + "\n…" : out;
  }

  /** The run consumes the edits context of its workspace. Clear the map and
   *  the context files of that workspace. */
  private clearUserEdits(ws: WorkspaceState): void {
    this.userEditsOf(ws).clear();
    this.removeUserEditsFiles(ws);
  }

  /** Remove the edits context files of a workspace's agent terminals. */
  private removeUserEditsFiles(ws: WorkspaceState): void {
    for (const id of ws.terminalIds) {
      const inst = this.runtime.get(id);
      if (inst?.type !== "agent") continue;
      // Remove from the terminal's OWN events dir: a candidate's bridge
      // reads its candidate dir, not the primary's.
      void this.removeEventLeaf(inst, `edits-${id}.md`);
    }
  }

  /** Close one candidate by its exact terminal identity after a failed
   * startup handshake. Worldline has already removed its routing, so any
   * late sidecar records from this process are intentionally ignored. */
  private terminateCandidate(id: string): void {
    this.runtime.get(id)?.pty.killGroup();
    this.closeTerminal(id);
  }

  private closeTerminal(id: string): void {
    const inst = this.runtime.get(id);
    if (!inst || inst.closed) return;
    // A user close invalidates queued output.  The PTY exit callback may run
    // later, but its stale tail must not leak into a newly opened terminal
    // that happens to reuse the same renderer tab.
    this.runtime.markClosed(id);
    inst.pty.cancelOutput();
    this.newCommandBuffers.delete(id);
    this.busyAgents.delete(id);
    this.autoVerifyTasks.delete(id);
    this.autoVerifyFailures.delete(id);
    if (inst.captureTimer) {
      clearTimeout(inst.captureTimer);
      inst.captureTimer = null;
    }
    // Closing cancels the debounce timer, and PTY exit would cancel a
    // rescheduled one. Enqueue on the workspace now so leftover hints still
    // enter the lineage before the process map drops this terminal.
    const captureWs = this.workspaceOfTerminal(inst);
    if (
      captureWs
      && inst.currentRun
      && (inst.momentDots.length > 0 || inst.pendingHints.size > 0)
      && !this.disposed
      && !this.projectIsSwitching(this.projectOfTerminal(inst.id)?.id)
    ) {
      this.trackRecordingTask(this.runMomentCapture(inst, captureWs));
    }
    if (this.verifyRuns.has(id)) this.cancelVerify(id);
    inst.pty.killGroup("SIGTERM");
    inst.pty.kill("SIGTERM");
    type TerminalExitHandler = (code: number, origin?: "native" | "forced") => void | Promise<void>;
    const existingOnExit = inst.pty.onExit as TerminalExitHandler;
    const killWatchdog = setTimeout(() => {
      if (!this.runtime.has(id) || inst.exitHandled) return;
      try {
        inst.pty.killGroup("SIGKILL");
      } catch (error) {
        console.warn(`[main] SIGKILL process-group failed for ${id}: ${(error as Error).message}`);
      }
      try {
        inst.pty.kill("SIGKILL");
      } catch (error) {
        console.warn(`[main] SIGKILL failed for ${id}: ${(error as Error).message}`);
      }
      // Native PTY exit delivery is best-effort after forced termination. Run
      // the same fenced cleanup path so stale terminal state cannot survive.
      // The second argument marks this 137 as forced cleanup, not a native wait status.
      if (existingOnExit) {
        try {
          existingOnExit(137, "forced");
        } catch (error) {
          console.warn(`[main] forced terminal cleanup failed for ${id}: ${(error as Error).message}`);
        }
      }
    }, 2000);
    inst.pty.onExit = async (code, origin: "native" | "forced" = "native") => {
      clearTimeout(killWatchdog);
      if (existingOnExit) await existingOnExit(code, origin);
    };
    // Native exit or the hard-timeout fallback removes it from the map.
  }

  private closeUserTerminal(id: string): void {
    const inst = this.runtime.get(id);
    if (!inst || inst.closed) return;
    const owner = this.projectOfTerminal(id);
    inst.interruptedAt = Date.now();
    this.closeTerminal(id);
    // Persist the user's close intent immediately. Waiting for the process
    // exit callback loses it when the app quits while PTY teardown is still
    // in flight. saveTerminalRoster excludes the now-closed live instance.
    if (inst.persist && owner && !this.projectIsSwitching(owner.id)) {
      // Tabs that failed to restore stay saved: only the restore notice
      // discards them, never an unrelated close.
      owner.unrestoredTerminals = owner.unrestoredTerminals.filter((entry) => entry.id !== id);
      this.saveTerminalRoster(owner);
    }
    // Closed terminals remain in the process map until ordered PTY output
    // drains, but must disappear from the authoritative renderer roster now.
    this.sendInstances();
  }

  private async selectTerminal(id: unknown, generation: unknown): Promise<import("../shared/types.js").ProjectActivateResult> {
    const ref = parseTerminalTarget(id, generation);
    const inst = ref ? this.runtime.get(ref.id) : undefined;
    const target = this.captureRendererSendTarget();
    const project = inst ? this.projectOfTerminal(inst.id) : null;
    const workspace = inst ? this.workspaceOfTerminal(inst) : null;
    if (!ref || !inst || inst.closed || inst.generation !== ref.generation || !target || !project || !workspace
      || this.disposed || this.projectIsSwitching(project.id) || project.id !== this.activeProjectId) return { ok: false };
    this.terminalSelection = { ...ref, target };
    const activation = this.workspaceActivation;
    // Repeated selection waits for the same in-flight activation rather than
    // advancing its epoch and superseding the original caller.
    const pending = activation?.projectId === project.id && activation.workspaceId === workspace.id
      && activation.activationGeneration === project.activationGeneration
      && activation.selectionAction === this.projectSelectionAction
      && !!activation.target && isPtyRendererSendTargetCurrent(target, activation.target) && activation.current(ref)
      ? activation.promise : this.activateProject(project.id, target, undefined, workspace.id, ref);
    const folder = await pending;
    if (!folder || this.selectedTerminal() !== inst || inst.generation !== ref.generation
      || this.workspaceOfTerminal(inst) !== workspace || folder.workspaceId !== workspace.id
      || project.activationGeneration !== folder.activationGeneration) return { ok: false };
    return { ok: true, folder };
  }

  private selectedTerminal(): AgentTerminalInstance | null {
    const selected = this.terminalSelection;
    if (!selected || !isPtyRendererSendTargetCurrent(this.captureRendererSendTarget(), selected.target)) return null;
    const inst = this.runtime.get(selected.id);
    if (!inst || inst.closed || inst.generation !== selected.generation
      || this.disposed || this.projectIsSwitching(this.activeProjectId ?? undefined)
      || this.projectOfTerminal(inst.id)?.id !== this.activeProjectId
      || !this.projectWorkspace({ projectId: inst.projectId, workspaceId: inst.workspaceId })) return null;
    return inst;
  }

  private terminalCloseImpact(inst: AgentTerminalInstance): TerminalCloseImpact {
    return {
      id: inst.id,
      generation: inst.generation,
      projectRoot: this.projectOfTerminal(inst.id)?.cwd ?? null,
      cwd: inst.cwd,
      type: inst.type,
      working: !inst.pty.hasExited && (inst.busy || hasLiveAgentWork(this.activityInputs.get(inst.id) ?? emptyActivityInput())),
      exited: inst.pty.hasExited,
      runId: inst.currentRun?.id ?? null,
      dispatchTask: closeTaskText(this.dispatchRuns.get(inst.id)?.taskText),
      taskText: closeTaskText(inst.pendingPrompt?.text ?? (inst.currentRun?.settledAt === null ? inst.currentRun.promptText : null)),
      promptPayloadFile: inst.pendingPrompt?.file ?? inst.currentRun?.promptPayloadFile ?? null,
      childRunIds: this.subagents.activeRunIds(inst.id),
      verifying: this.verifyRuns.has(inst.id) || this.verifyJobs.has(inst.id),
      verifyPid: this.verifyJobs.get(inst.id)?.child.pid ?? null,
      changedFiles: inst.modified.size,
    };
  }

  /** User requests share one gate. Internal teardown never asks again. */
  private requestTerminalClose(id: string, generation: number): Promise<TerminalCloseResult> {
    const inst = this.runtime.get(id);
    if (!inst || inst.closed || inst.generation !== generation) {
      return Promise.resolve({ ok: false, error: "the terminal is no longer available" });
    }
    const pending = this.terminalCloseRequests.get(inst);
    if (pending) return pending;
    const promise = this.performTerminalClose(inst).catch((error) => ({ ok: false, error: `could not close terminal: ${(error as Error).message}` }));
    this.terminalCloseRequests.set(inst, promise);
    void promise.finally(() => this.terminalCloseRequests.delete(inst));
    return promise;
  }

  private async performTerminalClose(inst: AgentTerminalInstance): Promise<TerminalCloseResult> {
    const rendererTarget = this.captureRendererSendTarget();
    if (!rendererTarget) return { ok: false, error: "the terminal context is unavailable" };
    const project = this.projectOfTerminal(inst.id);
    const current = (): boolean => !this.disposed && this.runtime.get(inst.id) === inst && !inst.closed
      && this.projectOfTerminal(inst.id) === project && !this.projectIsSwitching(project?.id)
      && isPtyRendererSendTargetCurrent(this.captureRendererSendTarget(), rendererTarget);
    // Closing one terminal is immediate; project close and app quit still confirm.
    if (!current()) return { ok: false, error: "the terminal context has changed" };
    this.closeUserTerminal(inst.id);
    return { ok: true };
  }

  private async closeActiveTerminal(): Promise<void> {
    const inst = this.selectedTerminal();
    if (!inst) return;
    const result = await this.requestTerminalClose(inst.id, inst.generation);
    const win = this.win;
    if (!result.ok && result.error && win && !win.isDestroyed()) {
      await dialog.showMessageBox(win, { type: "warning", message: "Terminal not closed", detail: result.error }).catch((error) => {
        console.warn(`[main] could not report terminal close failure: ${(error as Error).message}`);
      });
    }
  }

  private async requestTerminalInterrupt(id: string, generation: number, ownsSelection: () => boolean = () => true): Promise<TerminalCloseResult> {
    const inst = this.runtime.get(id);
    if (!inst || inst.closed || inst.generation !== generation) return { ok: false, error: "the terminal is no longer available" };
    const rendererTarget = this.captureRendererSendTarget();
    const project = this.projectOfTerminal(id);
    const workspaceId = inst.workspaceId;
    const cwd = inst.cwd;
    if (!rendererTarget) return { ok: false, error: "the terminal context is unavailable" };
    const current = (): boolean => !this.disposed && !inst.closed && this.runtime.get(id) === inst
      && inst.generation === generation && inst.workspaceId === workspaceId && inst.cwd === cwd
      && this.projectOfTerminal(id) === project && !this.projectIsSwitching(project?.id) && ownsSelection()
      && isPtyRendererSendTargetCurrent(this.captureRendererSendTarget(), rendererTarget);
    if (!current()) return { ok: false, error: "the terminal context has changed" };
    const impact = this.terminalCloseImpact(inst);
    const options = closeConfirmation({ kind: "interrupt", id }, [impact]);
    if (options) {
      const win = this.win;
      if (!win || win.isDestroyed()) return { ok: false, error: "confirmation is unavailable" };
      try {
        this.revealWindowForSheet();
        const result = await dialog.showMessageBox(win, options);
        if (result.response !== 0) return { ok: false, cancelled: true };
      } catch (error) {
        return { ok: false, error: `could not confirm interrupt: ${(error as Error).message}` };
      }
    }
    if (!current() || JSON.stringify(this.terminalCloseImpact(inst)) !== JSON.stringify(impact)) {
      return { ok: false, error: "the terminal's work changed while confirming; try again to review it" };
    }
    inst.interruptedAt = Date.now();
    inst.pty.interrupt();
    return { ok: true };
  }

  private async abortActive(): Promise<void> {
    const inst = this.selectedTerminal();
    if (!inst) return;
    const result = await this.requestTerminalInterrupt(inst.id, inst.generation, () => this.selectedTerminal() === inst);
    if (!result.ok && result.error) console.warn(`[main] ${result.error}`);
  }

  private instanceList(): InstanceSummary[] {
    const live = orderByStrip(
      [...this.runtime.values()].filter((t) => !t.closed),
      [...this.projects.values()].map((project) => ({ id: project.id, terminalIds: [...project.terminalIds] })),
    );
    return live.map((t) => ({
      id: t.id,
      generation: t.generation,
      cwd: t.cwd,
      busy: t.busy,
      activity: activityView(activityFor(this.activityInputs.get(t.id) ?? emptyActivityInput())),
      type: t.type,
      engine: t.engine,
      shellName: t.shellName,
      workspaceId: t.workspaceId,
      projectId: t.projectId ?? undefined,
      dispatchWorker: this.dispatchWorkers.has(t.id),
      dispatchTask: this.dispatchWorkers.get(t.id),
      modified: [...t.modified.values()],
      recorderState: t.recorderState,
      recorderDetail: t.recorderDetail,
      verify: t.type === "agent" ? t.verify : null,
      model: t.type === "agent" ? t.model : null,
      thinkingLevel: t.type === "agent" ? t.thinkingLevel : null,
      usage: t.type === "agent" ? t.usage : null,
    }));
  }

  private sendInstances(expected?: PtyRendererSendTarget | null): void {
    this.send("instances:list", this.instanceList(), expected);
  }

  private workSummary(projectId: unknown) {
    if (typeof projectId !== "string" || projectId.length > 64) return null;
    const project = this.projects.get(projectId);
    if (!project) return null;
    const terminals = [...project.terminalIds].flatMap((id) => {
      const inst = this.runtime.get(id);
      if (!inst || inst.closed || inst.projectId !== project.id) return [];
      const workspace = project.workspaces.get(inst.workspaceId) ?? null;
      return [{
        id: inst.id, generation: inst.generation, type: inst.type, model: inst.model,
        activity: inst.type === "agent" || (inst.observesExternalHooks && this.activityInputs.has(id))
          ? activityView(activityFor(this.activityInputs.get(id) ?? emptyActivityInput())) : null,
        workspace, verify: inst.verify,
        dispatchAssignment: this.dispatchRuns.get(inst.id) ?? null,
        trackedChanges: inst.modified.size, plan: inst.plan,
      }];
    });
    return projectWorkSummary(project, terminals, project.worldlines?.recoverySummaries() ?? [], project.worldlines?.list() ?? []);
  }

  private workOverview(): WorkOverview {
    // workSummary walks each project's authoritative ids with direct Map lookups.
    // Across all projects this collects each owned terminal once, not once per project.
    return workOverview([...this.projects.keys()].flatMap((id) => {
      const summary = this.workSummary(id);
      return summary ? [summary] : [];
    }));
  }

  private async inspectWorkAttention(id: unknown): Promise<WorkAttentionInspectResult> {
    if (typeof id !== "string" || !/^work-[a-f0-9]{64}$/.test(id)) {
      return { ok: false, error: "Invalid attention target." };
    }
    const item = this.workOverview().items.find((item) => item.id === id);
    const project = item ? this.projects.get(item.projectId) : undefined;
    if (!item || !project || this.disposed || this.projectIsSwitching(project.id)) {
      return { ok: false, error: "This attention item is no longer available." };
    }
    const selectionAction = this.beginProjectSelectionAction();
    const folder = await this.activateProject(project.id, undefined, selectionAction);
    // Auth/activation awaits can overlap close, navigation, source movement or resolution.
    // Both selection action and activation epoch must still own the active slot.
    if (!folder || this.disposed || this.projects.get(project.id) !== project
      || this.projectIsSwitching(project.id) || this.activeProjectId !== project.id
      || this.projectSelectionAction !== selectionAction
      || this.projectActivationGeneration !== folder.activationGeneration
      || project.activationGeneration !== folder.activationGeneration) {
      return { ok: false, error: "Attention navigation was superseded." };
    }
    const current = this.workOverview().items.find((item) => item.id === id);
    if (!current) return { ok: false, error: "This attention item changed while opening." };
    return { ok: true, folder, action: current.action };
  }

  /**
   * Resolve a clicked native notification through the same work inspection
   * path as the Attention view. The notifier already called focusWindow().
   */
  private async openAttentionTarget(target: AttentionTarget): Promise<void> {
    if (this.disposed) return;
    const live = this.runtime.get(target.terminalId);
    const project = (target.projectId ? this.projects.get(target.projectId) : undefined)
      ?? (live ? this.projectOfTerminal(live.id) : undefined);
    if (!project || this.projectIsSwitching(project.id)) return;
    const items = this.workOverview().items.filter((item) => item.terminalId === target.terminalId);
    const mapped = ATTENTION_WORK_REASON[target.reason];
    const item = (target.taskText ? items.find((entry) => entry.taskText === target.taskText) : undefined)
      ?? (mapped ? items.find((entry) => entry.reason === mapped) : undefined);
    if (item) {
      const result = await this.inspectWorkAttention(item.id);
      if (result.ok) this.send("work:reveal", { folder: result.folder, action: result.action });
      return;
    }
    // A pass verdict has no attention row: activate the owner and reveal its terminal.
    const selectionAction = this.beginProjectSelectionAction();
    const folder = await this.activateProject(project.id, undefined, selectionAction);
    const inst = this.runtime.get(target.terminalId);
    if (!folder || !inst || inst.closed) return;
    this.send("work:reveal", {
      folder,
      action: { kind: "terminal", terminalId: inst.id, generation: inst.generation },
    });
  }

  private verifyReport(id: unknown, generation: unknown): string | null {
    const target = parseTerminalTarget(id, generation);
    const inst = target ? this.runtime.get(target.id) : undefined;
    if (!target || !inst || inst.closed || inst.type !== "agent" || inst.generation !== target.generation
      || !this.projectOfTerminal(inst.id)) return null;
    return formatVerifyContext(inst.verify, inst.verifyOutput);
  }

  // -------------------------------------------------------------- sidecar ---
  // Keep: sidecar drain stays on TerminaApp; TerminalRuntime owns the queues.

  private trackRecordingTask<T>(task: Promise<T>): void {
    this.recordingTasks.add(task);
    void task.then(
      () => this.recordingTasks.delete(task),
      () => this.recordingTasks.delete(task),
    );
  }

  private async drainRecordingTasks(): Promise<void> {
    while (this.recordingTasks.size > 0) {
      await Promise.all([...this.recordingTasks].map((task) => task.catch(() => undefined)));
    }
  }

  private async drainSidecarQueues(ids?: Iterable<string>): Promise<void> {
    await this.runtime.drainSidecarQueues(ids);
  }

  private clearSidecarQueues(ids?: Iterable<string>): void {
    this.runtime.clearSidecarQueues(ids);
  }

  private enqueueSidecarEvent(terminalId: string, event: SidecarEvent): SidecarEventDelivery {
    return this.runtime.enqueueSidecar(terminalId, event);
  }

  private async handleSidecarEvent(terminalId: string, event: SidecarEvent): Promise<void> {
    if (this.disposed) return;
    if (event.t === "mutation_request" || event.t === "mutation_finished") {
      const child = this.subagents.streamInfo(terminalId);
      const owner = this.runtime.get(child?.parentTerminalId ?? terminalId);
      if (!owner || !event.requestId || !/^[A-Za-z0-9_-]{1,128}$/.test(event.requestId)) return;
      if (event.t === "mutation_finished") this.runtime.finishMutation(terminalId, event.requestId);
      else await this.admitTerminalMutation(owner, terminalId, event.requestId);
      return;
    }
    if (this.subagents.hasStream(terminalId)) {
      // Child liveness only (booted/activity/touched for merge evidence).
      // Settlement stays exit-authoritative; no dots are fabricated onto
      // any terminal timeline.
      this.subagents.noteChildEvent(terminalId, event.t, event.t === "tool" ? event.path : undefined);
      return;
    }
    const inst = this.runtime.get(terminalId);
    if (!inst) return;
    // A sidecar callback can yield across store/file work. Keep every push
    // from this event tied to the document that admitted it.
    const rendererTarget = this.captureRendererSendTarget();
    this.foldSidecarActivity(inst, event, rendererTarget);
    switch (event.t) {
      // ---- run-boundary events (WORLDLINES §6.3) ----
      case "preflight_request":
        {
          const task = this.handlePreflightRequest(inst, String(event.requestId ?? ""), Number(event.deadlineAt), rendererTarget, event.readOnly === true);
          this.trackRecordingTask(task);
          await task;
        }
        break;
      case "preflight_cancel": {
        const requestId = String(event.requestId ?? "");
        for (const [token, pending] of this.pendingPreflights) {
          if (pending.terminalId !== inst.id || pending.requestId !== requestId) continue;
          this.expirePreflight(token, "cancel");
          break;
        }
        if (!inst.busy) {
          this.sourceAdmissions.finish(inst.id, inst.generation);
          this.rejectDispatchStart(inst, "run startup was cancelled");
        }
        break;
      }
      case "prompt": {
        const file = String(event.file ?? "");
        // The payload file must be a plain name inside the events dir, and
        // must carry this terminal's prompt- prefix: any other agent-chosen
        // name is not a prompt payload and must never become persisted text.
        if (!file || file.includes("/") || file.includes("\\")) break;
        if (!file.startsWith(`prompt-${terminalId}-`)) break;
        try {
          const dir = this.eventsDirOf(inst);
          const payloadPath = await this.safeEventsFile(dir, file);
          if (!payloadPath) throw new Error("prompt payload path is outside the events directory");
          // The worker stats, reads, and parses the file: the main thread never
          // holds the 20 MB string (issue #60). Identical slicing; fail-closed.
          const payload = await readPromptPayloadFile(payloadPath, {
            maxBytes: MAX_PROMPT_BYTES,
            textCap: 64000,
            contextCap: 0,
            offload: (path, maxBytes, textCap, contextCap) =>
              this.sessionFork.readPrompt({ path, maxBytes, textCap, contextCap }),
          });
          if (!payload) throw new Error("prompt payload is unavailable");
          inst.pendingPrompt = {
            file,
            text: payload.text,
            images: payload.images.length,
          };
          if (inst.pendingPrompt.text && this.isNewCommand(inst.pendingPrompt.text)) {
            await this.clearForNewSession(terminalId, rendererTarget);
          }
        } catch {
          inst.pendingPrompt = null;
        }
        break;
      }
      case "steer_input":
        // A steering or queued follow-up message: the open run cannot be
        // replayed as one task.
        if (inst.currentRun && inst.currentRun.replayable) {
          inst.currentRun.replayable = false;
          inst.currentRun.reason = "a steering message interrupted the run";
          inst.currentRun.steering = true;
        }
        break;
      case "checkpoint_request":
        {
          const task = this.handleCheckpointRequest(
            inst,
            String(event.requestId ?? ""),
            String(event.kind ?? "settled"),
            String(event.entryId ?? ""),
            rendererTarget,
          );
          this.trackRecordingTask(task);
          await task;
        }
        break;
      case "checkpoint_result":
        // Informational; the run record carries the result already.
        break;
      case "session_ready": {
        // The bridge consumed the candidate startup control.
        const readyOk = event.ok === true;
        this.projectOfTerminal(terminalId)?.worldlines?.onSessionReady(terminalId, readyOk, event.error ?? null, {
          bridgeId: event.bridgeId,
          seq: event.seq,
          generation: event.generation,
          opId: event.opId,
        });
        break;
      }
      case "agent_settings":
        this.applyAgentSettings(inst, event.model, event.thinkingLevel, event.usage, rendererTarget, event.permissions);
        break;
      case "agent_start":
        this.applyAgentSettings(inst, event.model, event.thinkingLevel, undefined, rendererTarget, event.permissions);
        inst.busy = true;
        this.sourceAdmissions.start(inst.id, inst.generation);
        // Track busy agents: a second agent starting in the same workspace
        // overlaps this run (marked in coupleRunStart, WORLDLINES §5).
        if (inst.type === "agent") this.busyAgents.add(inst.id);
        // A candidate run invalidates its comparison's evidence: the head
        // moved (WORLDLINES §6.8 — results are bound to the measured state).
        const agentOwner = this.projectOfTerminal(inst.id);
        const candHit = (agentOwner?.worldlines?.list() ?? []).find((w) => w.terminalId === inst.id);
        // The run consumes the user-edits context (the extension already read
        // it in before_agent_start). Clear it so the next run stays fresh.
        const startWs = this.workspaceOfTerminal(inst);
        if (startWs) this.clearUserEdits(startWs);
        this.clearMailbox(inst.id);
        // File-tool progress is per run. The Plan Board stays until a /plan
        // turn replaces it or /clear drops the session.
        inst.touched = new Set();
        inst.pendingFileTools = new Map();
        inst.toolOutcomes = new Map();
        this.sendTimelinePrefix(inst, rendererTarget);
        // Retain the original baseline of every file already in Change Review.
        // The modified list spans turns, so replacing those baselines here would
        // make earlier files appear unchanged after the next prompt. Untouched
        // files are baselined on first touch (issue #60), not snapshotted here.
        this.prepareRunBaselines(inst);
        inst.runSnapshots.clear();
        inst.runSnapshotBytes = 0;
        inst.lastToolAt.clear();
        inst.pendingHints = new Set();
        inst.momentDots = [];
        inst.captureTimer = null;
        // The run records moments: the recorder state follows the store.
        const startWs2 = this.workspaceOfTerminal(inst);
        void agentOwner?.storePromise?.then((s) => {
          if (!this.disposed && !this.projectIsSwitching(agentOwner?.id) && this.runtime.has(inst.id)) {
            this.setRecorderState(
              inst,
              !s || startWs2?.recordError ? "paused" : startWs2 && !startWs2.indexDone ? "indexing" : "ready",
              rendererTarget,
            );
          }
        });
        // Couple the run to its start preflight when the token matches. Publish
        // the boundary only when it has both immutable source and session
        // addresses; every visible timeline dot is therefore forkable.
        await this.coupleRunStart(inst, event);
        if (inst.currentRun?.startStateId) {
          this.pushTimeline(inst, {
            t: "agent_start",
            stateId: inst.currentRun.startStateId,
            entryId: event.parentEntryId ?? event.entryId ?? null,
            model: inst.currentRun.model,
            runStartStateId: inst.currentRun.startStateId,
          }, rendererTarget);
        }
        // A dispatch worker started: mark its task active on the owner board.
        const dispatchStart = this.dispatchRuns.get(inst.id);
        if (dispatchStart) {
          const ownerInst = this.runtime.get(dispatchStart.ownerId);
          const task = ownerInst ? findTaskByText(ownerInst.plan, dispatchStart.taskText) : undefined;
          if (ownerInst && task) {
            task.state = "active";
            this.savePlanRoster(ownerInst);
            this.sendPlan(ownerInst, rendererTarget);
          }
        }
        this.send("busy", { instanceId: inst.id, busy: true }, rendererTarget);
        this.sendInstances(rendererTarget);
        // Push invalidation after the busy state. The renderer must not start
        // evidence from the stale idle view between these two updates.
        if (candHit) this.markCandidateEvidenceStale(candHit.comparisonId);
        break;
      case "agent_start_rejected":
        if (!inst.busy) {
          this.sourceAdmissions.finish(inst.id, inst.generation);
          this.rejectDispatchStart(inst, event.error ?? "the prompt did not start");
          this.sendInstances(rendererTarget);
        }
        break;
      case "agent_settled":
        inst.busy = false;
        this.sourceAdmissions.finish(inst.id, inst.generation);
        this.busyAgents.delete(inst.id);
        if (event.error && inst.currentRun) {
          inst.currentRun.replayable = false;
          inst.currentRun.reason = event.error === "interrupted" ? "run interrupted" : `run failed: ${event.error}`;
          inst.currentRun.settledAt = Date.now();
          inst.currentRun = null;
          this.send("worldline:runs-changed", { terminalId: inst.id }, rendererTarget);
        }
        // Settlement releases execution ownership even when paths are incomplete.
        const dispatchEnd = this.dispatchRuns.get(inst.id);
        if (dispatchEnd) {
          const ownerInst = this.runtime.get(dispatchEnd.ownerId);
          const task = ownerInst ? findTaskByText(ownerInst.plan, dispatchEnd.taskText) : undefined;
          const end = event.error && event.error !== "interrupted" ? "failed"
            : inst.interruptedAt !== undefined || event.error === "interrupted" ? "interrupted" : "settled";
          const outcome = task ? settleDispatchTask(task, inst, end) : "incomplete";
          this.writeDispatchSettleNote(inst, outcome);
          this.noteDispatchTaskDone(inst, ownerInst, task, dispatchEnd.taskText, outcome);
          if (ownerInst) {
            this.savePlanRoster(ownerInst);
            this.sendPlan(ownerInst, rendererTarget);
            this.collectWorker(inst, ownerInst, rendererTarget);
            this.maybeAutoVerify(inst.workspaceId === ownerInst.workspaceId ? ownerInst : inst, outcome === "completed" ? task?.text ?? null : null);
          }
          // The run entry goes; the tab label stays until the terminal exits.
          this.dispatchRuns.delete(inst.id);
        } else if (inst.type === "agent") {
          // The owner's own run settled with a failing verify on record:
          // re-verify the fix automatically, bounded by the attempt cap.
          this.maybeAutoReverify(inst);
          // Refresh static diagnostics in the background when the tree moved.
          // Generation-cached and silent; the result lands in context.
          void this.diagnostics.run(inst);
        }
        // The settled marker is published by the checkpoint handler only after
        // its immutable source state has been captured.
        this.send("busy", { instanceId: inst.id, busy: false }, rendererTarget);
        this.send("modified:list", { instanceId: inst.id, files: [...inst.modified.values()] }, rendererTarget);
        this.sendInstances(rendererTarget);
        break;
      case "plan": {
        await this.applyPlanMessage(inst, String(event.text ?? ""), rendererTarget);
        break;
      }
      case "tool": {
        const rawPath = String(event.path ?? "");
        // Resolve every sidecar path from the terminal's own workspace. Never
        // consult the active project for hidden terminals or malformed state.
        const toolWs = this.workspaceOfTerminal(inst);
        const toolProject = this.projectOfTerminal(inst.id);
        if (!toolWs || !toolProject) return;
        const path = await this.canonicalPath(isAbsolute(rawPath) ? rawPath : join(toolWs.root, rawPath));
        if (!path) return;
        // Reject file-tool paths outside this workspace (including symlink
        // escapes); the sandbox is defense in depth, not the owner lookup.
        if (!await this.withinRoot(path, toolWs.root)) return;
        const toolName = String(event.toolName ?? "");
        // Pre-run baseline capture. The rules:
        // - agent_start snapshots the watcher cache (best source when present).
        // - edit/apply_patch reconstruct from the edit args — correct in both
        //   poll orderings (landed or not). They also recover a null baseline
        //   invalid baseline from a first-touch write without cached content.
        // - write/create_file defer to the watcher change event, which knows
        //   the authoritative status and carries prev when available.
        // A bounded producer preview is diagnostic only; applying it would
        // manufacture a partial baseline. The watcher/file remains the
        // authority for that state-mutating tool.
        const eventEdits = event.editsTruncated === true ? undefined : event.edits;
        if (toolName === "edit" || toolName === "apply_patch") {
          const current = inst.baselines.get(path);
          if (current === undefined) {
            const status = inst.modified.get(path)?.status;
            if (status !== "created") {
              const baseline = (await this.reconstructBaseline(path, eventEdits)) ?? this.workspaceOfTerminal(inst)?.watcher?.lastContents.get(path);
              if (baseline !== undefined) this.setBaseline(inst, path, baseline);
            }
            // A file created this run stays undefined until the watcher confirms it.
          } else if (current === null && inst.modified.get(path)?.status === "modified") {
            const baseline = await this.reconstructBaseline(path, eventEdits);
            if (baseline !== undefined) this.setBaseline(inst, path, baseline);
          }
        }
        const status = toolName === "write" ? await this.classifyWrite(path) : "modified";
        await this.recordModified(inst, path, status);
        if ((toolName === "write" || toolName === "create_file") && !inst.baselines.has(path)) {
          this.trackRecordingTask(this.fillBaseline(inst, path, status));
        }
        const rel = await this.rel(path, toolWs!.root);
        // Fork Any Moment: hint the tool path at tool start so the next
        // capture carries the write even when the watcher change lands
        // after the capture timer. Watcher-filtered paths stay out: the
        // core trusts hints, and a full capture would exclude them.
        if (rel && !toolWs.watcher?.isIgnored(rel)) this.addPendingHint(inst, rel);
        inst.touched.add(rel);
        const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
        if (toolCallId && rel) inst.pendingFileTools.set(toolCallId, rel);
        await this.updatePlanProgress(inst, path, rendererTarget);
        this.sendTimelinePrefix(inst, rendererTarget);
        this.send("tool:target", { projectId: toolProject.id, workspaceId: toolWs.id, path, relPath: rel, toolName }, rendererTarget);
        // Session Timeline: snapshot the file as of this tool call. Create
        // the event object first so a watcher/tool_end fill can find it later.
        // The tool call and entry ids make the dot a forkable moment.
        const ev: Omit<TimelineEvent, "seq" | "ts"> = {
          t: "tool",
          toolName,
          path,
          relPath: await this.rel(path, toolWs!.root),
          toolCallId: event.toolCallId ?? null,
          entryId: event.entryId ?? null,
          model: inst.currentRun?.model ?? null,
        };
        const snapshot = await this.toolSnapshot(inst, path, toolName, eventEdits, ev);
        if (snapshot?.content !== undefined) ev.content = snapshot.content;
        if (snapshot?.status) ev.status = snapshot.status;
        this.pushTimeline(inst, ev, rendererTarget);
        break;
      }
      case "tool_end": {
        const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
        const toolEv = toolCallId
          ? [...inst.timeline].reverse().find((e) => e.t === "tool" && e.toolCallId === toolCallId)
          : undefined;
        if (toolCallId) {
          const rel = inst.pendingFileTools.get(toolCallId);
          inst.pendingFileTools.delete(toolCallId);
          // Ignore ends with no matching file-tool start (read, bash, orphan).
          if (rel !== undefined) inst.toolOutcomes.set(rel, event.isError === true ? "error" : "ok");
        }
        if (toolEv) {
          toolEv.entryId = event.entryId ?? null;
          await this.finishTimelineWriteSnapshot(inst, toolEv);
          // A watcher capture can finish before the durable result address.
          // Publish through the same captured-moment owner once both exist.
          if (toolEv.stateId) this.attachMomentState(inst, toolEv.stateId, [toolEv], rendererTarget);
        } else await this.finishUnmatchedTimelineWriteSnapshots(inst);
        this.sendTimelinePrefix(inst, rendererTarget);
        // The tool finished: schedule the moment capture for its dots.
        if (inst.currentRun) this.scheduleMomentCapture(inst, rendererTarget);
        break;
      }
      case "subagent_spawn": {
        // The parent validated the spawn; the host owns everything after.
        // Unknown terminals were already rejected at admission, so this is
        // always a live owner. Candidates share this queue: the host refuses
        // worldline spawns without launching (the task file in the writable
        // candidate events dir is forgeable and ignored). Never blocks the
        // sidecar queue.
        const runId = typeof event.runId === "string" ? event.runId : "";
        const taskFile = typeof event.taskFile === "string" ? event.taskFile : "";
        if (runId && taskFile) void this.subagents.handleSpawn(terminalId, runId, taskFile);
        break;
      }
      case "subagent_cancel": {
        const runId = typeof event.runId === "string" ? event.runId : "";
        if (runId) this.subagents.kill(terminalId, runId, "cancelled by parent");
        break;
      }
    }
  }

  /**
   * Compute the file's content right after a tool call:
   * - edit/apply_patch: apply the edit regions to the previously known content
   * - write/create_file: the watcher cache (the change event usually lands
   *   around the same poll; if not, a delayed fill attaches it later)
   * The caller passes the event object so the delayed fill can locate it by
   * reference even if newer events arrive in between.
   */
  // ---------------------------------------------------- run boundaries ----

  private async admitTerminalMutation(inst: AgentTerminalInstance, streamId: string, requestId: string): Promise<void> {
    if (inst.readOnly) {
      this.writeAck(streamId, requestId, { ok: false, error: "This review worker is read-only." });
      return;
    }
    const workspace = this.workspaceOfTerminal(inst);
    try {
      const result = await this.runtime.admitMutation(inst, streamId, requestId, async () => {
        if (!workspace) return null;
        const directCommand = !inst.busy && streamId === inst.id;
        if (!this.sourceAdmissions.ownsWrite(inst.id, inst.generation, workspace.canonicalRoot)) {
          if (!directCommand || !(await this.admitSource(inst)).ok) return null;
          this.sourceAdmissions.start(inst.id, inst.generation);
        }
        // Source admission is the run's writer fence. The exclusive workspace
        // lease would block editor saves and sibling writers for a whole bash run.
        const release = () => { if (directCommand && !inst.busy) this.sourceAdmissions.finish(inst.id, inst.generation); };
        if (this.disposed || this.runtime.get(inst.id) !== inst || this.workspaceOfTerminal(inst) !== workspace
          || inst.closed || inst.pty.hasExited || (streamId !== inst.id && !this.subagents.hasStream(streamId))) {
          release();
          return null;
        }
        return release;
      });
      this.writeAck(streamId, requestId, result);
    } catch (error) {
      this.runtime.finishMutation(streamId, requestId);
      this.writeAck(streamId, requestId, { ok: false, error: error instanceof Error ? error.message : "action admission failed" });
    }
  }

  /** Write an acknowledgement file for the bridge to consume exactly once. */
  private writeAck(terminalId: string, requestId: string, payload: Record<string, unknown>): void {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) return;
    // The ack must land in the terminal's OWN events dir: a candidate's
    // bridge polls its candidate events dir, not the primary's. This write
    // is identity-checked but not queued through the snapshot core: a
    // capture in flight would otherwise delay the ack past the 15s wait.
    const inst = this.runtime.get(terminalId);
    const root = inst ? this.eventsBindingOf(inst) : this.eventsDirBinding;
    const dir = inst ? this.eventsDirOf(inst) : this.eventsDir;
    if (!root) return;
    const name = `ack-${terminalId}-${requestId}.json`;
    const task = (async () => {
      try {
        const st = await lstat(dir);
        if (!st.isDirectory() || String(st.dev) !== String(root.dev) || String(st.ino) !== String(root.ino)) {
          throw new Error("events directory identity changed");
        }
        const target = join(dir, name);
        await this.durableReplaceFile(target, JSON.stringify(payload), 0o600);
      } catch (error) {
        console.error(`[main] could not write ack terminal=${terminalId} request=${requestId}: ${String(error)}`);
      }
    })();
    this.ackWrites.add(task);
    void task.then(() => this.ackWrites.delete(task));
  }

  /** Ask the renderer to save every dirty model. Bounded wait. The workspace
   *  id scopes the waiter to its project on teardown. */
  private flushDirtyModels(
    writerId: string,
    workspaceId: string,
    timeoutMs = 5000,
    expected?: PtyRendererSendTarget | null,
  ): Promise<{ ok: boolean; failed: string[] }> {
    const project = this.projectOfWorkspace(workspaceId);
    if (!project) return Promise.resolve({ ok: false, failed: ["workspace is no longer owned by a project"] });
    // Candidate preparation uses persisted files. Its editor tabs are read-only;
    // recovered drafts must not be flushed into the candidate tree.
    if (project.workspaces.get(workspaceId)?.primary === false) return Promise.resolve({ ok: true, failed: [] });
    return new Promise((resolve) => {
      // Random per-request id: sequential ids let a stale or foreign report
      // resolve another request's waiter.
      const requestId = `flush-${randomUUID()}`;
      const timer = setTimeout(() => {
        this.flushWaiters.delete(requestId);
        resolve({ ok: false, failed: ["renderer did not answer the flush request"] });
      }, timeoutMs);
      this.flushWaiters.set(requestId, {
        workspaceId,
        resolve,
        timer,
      });
      const sent = this.send("editor:flush-request", { requestId, writerId, projectId: project.id, workspaceId }, expected);
      if (sent) return;
      clearTimeout(timer);
      this.flushWaiters.delete(requestId);
      resolve({ ok: false, failed: ["renderer is unavailable"] });
    });
  }

  private expireSourceAdmission(claim: SourceClaim): void {
    const inst = this.runtime.get(claim.id);
    if (inst?.generation !== claim.generation) return;
    if (inst.busy) {
      this.sourceAdmissions.admit(claim);
      this.sourceAdmissions.start(claim.id, claim.generation);
      return;
    }
    // Missing startup evidence is not proof that the child cannot write. Keep
    // its scope held while interrupting; settlement/PTY exit releases it.
    if (!inst.pty.hasExited) {
      this.sourceAdmissions.admit(claim);
      this.sourceAdmissions.start(claim.id, claim.generation);
    }
    this.rejectDispatchStart(inst, "source admission expired before the run started");
    for (const [token, pending] of this.pendingPreflights) {
      if (pending.terminalId === inst.id) this.expirePreflight(token, "timeout");
    }
    if (!inst.pty.hasExited) {
      inst.interruptedAt = Date.now();
      inst.pty.interrupt();
    }
  }

  private async admitSource(inst: AgentTerminalInstance, readOnly = false): Promise<{ ok: boolean; error?: string }> {
    readOnly ||= inst.readOnly;
    const ws = this.workspaceOfTerminal(inst);
    const project = this.projectOfTerminal(inst.id);
    if (!ws || !project) return { ok: false, error: "source folder is no longer open" };
    const root = await fsRealpath(ws.root);
    if (root !== ws.canonicalRoot) return { ok: false, error: "source folder changed; reopen it before retrying" };
    if (ws.primary) {
      const identity = await lstat(root, { bigint: true });
      if (String(identity.dev) !== project.primaryRootIdentity.dev || String(identity.ino) !== project.primaryRootIdentity.ino) {
        return { ok: false, error: "source folder was replaced; reopen it before retrying" };
      }
    }
    if (this.disposed || inst.closed || inst.pty.hasExited || this.runtime.get(inst.id) !== inst
      || this.workspaceOfTerminal(inst) !== ws || this.projects.get(project.id) !== project) {
      return { ok: false, error: "terminal closed before source admission" };
    }
    const writer = !ws.primary ? this.sourceWorkspaceWriter(root) : null;
    if (writer) return { ok: false, error: `Source files overlap with a file operation in ${writer.root}. Try again after it finishes.` };
    const groupId = this.dispatchRuns.get(inst.id)?.ownerId ?? inst.id;
    const result = this.sourceAdmissions.admit({ id: inst.id, generation: inst.generation, root, groupId, kind: "agent", ...(readOnly ? { access: "read" as const } : {}) });
    if (result.ok) return result;
    return { ok: false, error: this.sourceConflictText(result.conflict) };
  }

  private sourceConflictText(conflict: { id: string; root: string; kind: "agent" | "shell" }): string {
    const shell = conflict.kind === "shell" ? " Shell activity is unknown while its terminal is live." : "";
    return `Source files overlap with ${conflict.id} in ${conflict.root}.${shell} Stop that work or use a separate candidate before retrying.`;
  }

  /** A rejected structured start has no agent_settled boundary to release its task. */
  private rejectDispatchStart(inst: AgentTerminalInstance, error: string): void {
    const dispatch = this.dispatchRuns.get(inst.id);
    if (!dispatch || inst.busy) return;
    const owner = this.runtime.get(dispatch.ownerId);
    const task = owner ? findTaskByText(owner.plan, dispatch.taskText) : undefined;
    const end = inst.interruptedAt !== undefined ? "interrupted" : "failed";
    const outcome = task ? settleDispatchTask(task, inst, end) : end;
    this.writeDispatchSettleNote(inst, outcome, error);
    this.noteDispatchTaskDone(inst, owner, task, dispatch.taskText, outcome);
    if (owner) {
      this.collectWorker(inst, owner);
      this.savePlanRoster(owner);
      this.sendPlan(owner);
    }
    this.dispatchRuns.delete(inst.id);
  }

  /**
   * The start preflight (WORLDLINES §6.3 steps 2-5): lease, flush, capture
   * the start state, then answer the bridge with a one-use token. The lease
   * stays held until agent_start consumes the token.
   */
  private async handlePreflightRequest(
    inst: AgentTerminalInstance,
    requestId: string,
    deadlineAt: number,
    expected?: PtyRendererSendTarget | null,
    readOnly = false,
  ): Promise<void> {
    if (!requestId) return;
    const startedAt = Date.now();
    let stageStartedAt = startedAt;
    const timings: Record<string, number> = {};
    const markStage = (stage: string): void => {
      const now = Date.now();
      timings[stage] = now - stageStartedAt;
      stageStartedAt = now;
    };
    const report = (outcome: "ok" | "failed"): void => {
      const totalMs = Date.now() - startedAt;
      if (outcome === "failed" || totalMs >= 1000) {
        console.info(`[main] preflight ${outcome} terminal=${inst.id} request=${requestId} totalMs=${totalMs} remainingMs=${deadlineAt - Date.now()} stages=${JSON.stringify(timings)}`);
      }
    };
    const acknowledgeFailure = (error: string): void => {
      if (!inst.busy) this.sourceAdmissions.finish(inst.id, inst.generation);
      this.rejectDispatchStart(inst, error);
      this.writeAck(inst.id, requestId, { ok: false, error });
      report("failed");
    };
    if (!Number.isFinite(deadlineAt)) {
      acknowledgeFailure("preflight deadline is missing");
      return;
    }
    // Leave enough time for the descriptor-bound acknowledgement write and
    // the producer's 50 ms poll. Work that misses this shared deadline must
    // release its lease rather than creating an orphaned one-use token.
    const remainingBudget = (): number => deadlineAt - Date.now() - 250;
    const ws = this.workspaceOfTerminal(inst);
    if (!ws) {
      acknowledgeFailure("source folder is no longer open");
      return;
    }
    try {
      const admission = await this.admitSource(inst, readOnly);
      markStage("source");
      if (!admission.ok) {
        acknowledgeFailure(admission.error ?? "source admission failed");
        return;
      }
    } catch (error) {
      acknowledgeFailure(`source admission failed: ${(error as Error).message}`);
      return;
    }
    if (remainingBudget() <= 0) {
      acknowledgeFailure("preflight deadline expired during source admission");
      return;
    }
    const preflightOwner = this.projectOfTerminal(inst.id);
    if (!preflightOwner || preflightOwner.workspaces.get(ws.id) !== ws) {
      acknowledgeFailure("terminal project ownership is unavailable");
      return;
    }
    if (remainingBudget() <= 0) {
      acknowledgeFailure("preflight deadline expired before admission");
      return;
    }
    const leaseRequester = `preflight:${inst.id}:${requestId}`;
    const lease = await this.acquireWriteLease(ws.id, leaseRequester, Math.min(12000, Math.max(0, remainingBudget() - 4000)));
    markStage("lease");
    if (!lease.ok) {
      acknowledgeFailure(lease.error ?? "the workspace is busy");
      return;
    }
    const failHeldPreflight = (error: string): void => {
      this.releaseWriteLease(ws.id, leaseRequester);
      acknowledgeFailure(error);
    };
    if (remainingBudget() <= 0) {
      failHeldPreflight("preflight deadline exceeded while acquiring the workspace lease");
      return;
    }
    const flush = await this.flushDirtyModels(leaseRequester, ws.id, Math.min(5000, remainingBudget()), expected);
    markStage("flush");
    if (!flush.ok) {
      failHeldPreflight("could not save editor changes");
      return;
    }
    if (remainingBudget() <= 0) {
      failHeldPreflight("preflight deadline exceeded while saving editor changes");
      return;
    }
    let store: SnapshotStore | null;
    try {
      // The store/index bootstrap has no deadline of its own: race it
      // against the shared preflight budget so a slow initial index can
      // never burn the bridge's 15 s wait without an answer.
      const readyPromise = (async (): Promise<SnapshotStore | null> => {
        const ready = await preflightOwner.storePromise;
        await ws.indexReady;
        return ready;
      })();
      const readyBudgetMs = Math.max(0, remainingBudget());
      const ready = await Promise.race([
        readyPromise.then((readyStore) => ({ ok: true as const, readyStore })),
        new Promise<{ ok: false }>((resolve) => {
          setTimeout(() => resolve({ ok: false }), readyBudgetMs);
        }),
      ]);
      if (!ready.ok) {
        // The bootstrap keeps running without the lease; its outcome
        // reaches later preflights through storePromise/indexReady.
        readyPromise.then(
          () => undefined,
          () => undefined,
        );
        failHeldPreflight("preflight deadline exceeded while waiting for the snapshot store");
        return;
      }
      store = ready.readyStore;
      markStage("store");
    } catch (err) {
      // Store/index bootstrap can fail after the lease is acquired (for
      // example when the Rust core exits). Never strand that workspace lease.
      failHeldPreflight(err instanceof Error ? err.message : String(err));
      return;
    }
    if (remainingBudget() <= 0) {
      failHeldPreflight("preflight deadline exceeded while waiting for the snapshot store");
      return;
    }
    if (!store) {
      // Recording unavailable (no Git): the run proceeds without a token.
      this.releaseWriteLease(ws.id, leaseRequester);
      this.writeAck(inst.id, requestId, { ok: true, token: null });
      report("ok");
      return;
    }
    try {
      // The retained-blob budget (WORLDLINES §9): no new states past it.
      if ((ws.retainedBlobBytes ?? 0) > 256 * 1024 * 1024) {
        this.releaseWriteLease(ws.id, leaseRequester);
        this.setRecorderState(inst, "budget", expected);
        this.writeAck(inst.id, requestId, { ok: true, token: null });
        report("ok");
        return;
      }
      // gitHead is a single-flight core op: awaiting it outside the race
      // would let a busy core burn the bridge's wait with the lease held.
      const capturePromise = (async () => {
        // The project store also records candidates, but must read their own tree.
        const source = ws.primary ? undefined : { root: ws.root, gitDir: (await gitCommonDir(ws.root)) ?? ws.root };
        return store.capture(await gitHead(ws.root), ws.lastStateCommit ?? null, {}, {}, source);
      })();
      const budgetMs = Math.max(0, remainingBudget());
      const captured = await Promise.race([
        capturePromise.then((state) => ({ ok: true as const, state })),
        new Promise<{ ok: false }>((resolve) => {
          setTimeout(() => resolve({ ok: false }), budgetMs);
        }),
      ]);
      if (!captured.ok) {
        // Answer the producer now so the tailer can drop backpressure. The
        // in-flight capture keeps the lease until it returns; it must not
        // hold the sidecar queue or appends stall and the engine quarantines.
        acknowledgeFailure("preflight deadline exceeded while capturing the workspace");
        this.trackRecordingTask(capturePromise.then(
          () => undefined,
          () => undefined,
        ).then(() => {
          this.releaseWriteLease(ws.id, leaseRequester);
        }));
        return;
      }
      const state = captured.state;
      this.invalidateWorkspaceVerify(ws, "Source capture differs from the recorded test run", state.tree);
      markStage("capture");
      this.setWorkspaceState(ws, state.commit);
      ws.retainedBlobBytes = (ws.retainedBlobBytes ?? 0) + state.newBlobBytes;
      if (remainingBudget() <= 0) {
        failHeldPreflight("preflight deadline exceeded while capturing the workspace");
        return;
      }
      // Trust hashing queues behind every other core op on the shared
      // single-flight client: bound it so a busy core cannot burn the
      // bridge's wait without an answer either.
      const trustPromise = this.computeTrustHashes(preflightOwner);
      const trustBudgetMs = Math.max(0, remainingBudget());
      const trusted = await Promise.race([
        trustPromise.then((hashes) => ({ ok: true as const, hashes })),
        new Promise<{ ok: false }>((resolve) => {
          setTimeout(() => resolve({ ok: false }), trustBudgetMs);
        }),
      ]);
      if (!trusted.ok) {
        trustPromise.then(
          () => undefined,
          () => undefined,
        );
        failHeldPreflight("preflight deadline exceeded while hashing trust-sensitive files");
        return;
      }
      const trustHashes = trusted.hashes;
      markStage("trust");
      if (remainingBudget() <= 0) {
        failHeldPreflight("preflight deadline exceeded while hashing trust-sensitive files");
        return;
      }
      const token = randomUUID();
      const pending: PendingPreflight = {
        requestId,
        token,
        terminalId: inst.id,
        workspaceId: ws.id,
        startState: state,
        // The generation baseline is taken AFTER the capture: the flush
        // that precedes it bumps the generation, and the captured state
        // already includes the flushed bytes.
        generation: ws.generation,
        leaseRequester,
        expiresAt: Date.now() + 60000,
        timer: setTimeout(() => this.expirePreflight(token), 60000),
        trustHashes,
      };
      this.pendingPreflights.set(token, pending);
      this.writeAck(inst.id, requestId, { ok: true, token });
      report("ok");
    } catch (err) {
      failHeldPreflight(err instanceof Error ? err.message : String(err));
    }
  }

  /** A preflight that never reached agent_start releases its lease. */
  private expirePreflight(token: string, cause: "timeout" | "cancel" = "timeout"): void {
    const pending = this.pendingPreflights.get(token);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingPreflights.delete(token);
    this.releaseWriteLease(pending.workspaceId, pending.leaseRequester);
    const inst = this.runtime.get(pending.terminalId);
    // Cancel already folded `preflight_cancel`. Only the timer is a lease wait.
    if (inst && cause === "timeout") {
      this.foldActivity(inst, { t: "preflight_timeout", seq: inst.timelineSeq, at: Date.now() });
    }
  }

  /**
   * agent_start: consume the preflight token and open the run record.
   * A token-less agent_start is a retry or compaction of the open run.
   */
  private async coupleRunStart(inst: AgentTerminalInstance, event: AgentStartEvent): Promise<void> {
    // Explicit null names the empty session root; an omitted parent is unknown.
    const promptParentEntryId = event.parentEntryId === null ? "0" : event.parentEntryId ?? null;
    const token = String(event.preflightToken ?? "");
    const pending = token ? this.pendingPreflights.get(token) : undefined;
    const ws = this.workspaceOfTerminal(inst);
    const owner = this.projectOfTerminal(inst.id);
    if (owner) await this.initWorldlines(owner);
    const manager = owner?.worldlines ?? null;
    if (pending && pending.terminalId === inst.id) {
      this.pendingPreflights.delete(token);
      clearTimeout(pending.timer);
      this.releaseWriteLease(pending.workspaceId, pending.leaseRequester);
    }
    if (pending && pending.terminalId === inst.id || !(inst.currentRun && !inst.currentRun.settledAt)) {
      const hasPreflight = Boolean(pending && pending.terminalId === inst.id);
      const run: RunRecord = {
        id: `run-${randomUUID()}`,
        terminalId: inst.id,
        workspaceId: inst.workspaceId,
        startStateId: hasPreflight ? pending!.startState?.commit ?? null : null,
        settledStateId: null,
        promptPayloadFile: inst.pendingPrompt?.file ?? null,
        promptEventsDir: inst.pendingPrompt?.file ? this.eventsDirOf(inst) : null,
        promptText: inst.pendingPrompt?.text ?? null,
        promptEntryId: event.entryId ?? null,
        promptParentEntryId,
        settledEntryId: null,
        sessionFile: event.sessionFile ?? null,
        sessionBranchFile: null,
        uncertainSessionFile: null,
        trustHashes: pending ? pending.trustHashes : null,
        model: event.model ?? null,
        thinkingLevel: event.thinkingLevel ?? null,
        // Candidate start states support review, not primary-run replay.
        replayable: hasPreflight ? ws?.primary !== false : false,
        reason: hasPreflight
          ? (ws?.primary === false ? "candidate runs cannot be replayed" : null)
          : "the run started without a start preflight",
        interrupted: false,
        steering: false,
        overlap: hasPreflight ? this.overlapInWorkspace(inst.workspaceId, inst.id) : false,
        unownedEdits: 0,
        startedAt: Date.now(),
        settledAt: null,
        engine: "core",
      };
      if (hasPreflight) {
        // The source must not have changed between preflight and start.
        if (ws && ws.generation !== pending!.generation) {
          run.replayable = false;
          run.reason = "the source changed while the run started";
        }
        if (!run.sessionFile) {
          run.replayable = false;
          run.reason = "the session is not persisted";
        }
      }
      // A second agent running in the same workspace overlaps this run and
      // the other open run (WORLDLINES §5): both become ineligible.
      this.markOverlappingAgents(inst, run);
      this.pushRun(inst, run, manager);
    }
    const startedSessionId = String(event.sessionId ?? "") || inst.sessionId;
    if (inst.persist) {
      if (startedSessionId && isCoreSessionId(startedSessionId)) {
        const startedCoreFile = await this.coreSessionFile(startedSessionId, inst.cwd);
        if (startedSessionId === inst.sessionId || !this.sessionFileInUse(startedCoreFile)) {
          inst.sessionId = startedSessionId;
          inst.sessionFile = startedCoreFile;
        }
      }
    }
    const rosterOwner = this.projectOfTerminal(inst.id);
    if (inst.persist && rosterOwner) this.saveTerminalRoster(rosterOwner);
    // The staged prompt belongs to one run start. Clear it so a later
    // retry cannot reuse the previous run's payload.
    inst.pendingPrompt = null;
  }

  /** Mark this run and every other open agent in the same workspace. */
  private markOverlappingAgents(inst: AgentTerminalInstance, run: RunRecord): void {
    if (inst.type !== "agent") return;
    const root = this.workspaceOfTerminal(inst)?.canonicalRoot;
    if (!root) return;
    for (const otherId of this.busyAgents) {
      if (otherId === inst.id) continue;
      const other = this.runtime.get(otherId);
      const otherRoot = other && this.workspaceOfTerminal(other)?.canonicalRoot;
      if (!other || !otherRoot || !sourceTreesOverlap(root, otherRoot)) continue;
      run.overlap = true;
      run.replayable = false;
      run.reason = "another agent ran on the same source files";
      if (other.currentRun) {
        other.currentRun.overlap = true;
        if (other.currentRun.replayable) {
          other.currentRun.replayable = false;
          other.currentRun.reason = "another agent ran on the same source files";
        }
      }
    }
  }

  /** Store a run record on the live terminal and on the project catalog. */
  private pushRun(inst: AgentTerminalInstance, run: RunRecord, manager: WorldlineManager | null): void {
    inst.currentRun = run;
    manager?.recordRun(run);
  }

  private async cleanupPromptPayloads(inst: AgentTerminalInstance): Promise<void> {
    const keep = this.projectOfTerminal(inst.id)?.worldlines?.promptPayloadsOf(inst.id) ?? new Set<string>();
    const dir = this.eventsDirOf(inst);
    const root = this.eventsBindingOf(inst);
    if (!root) return;
    try {
      const entries = await boundPromotionListEntries({ root: dir, rootIdentity: root });
      for (const entry of entries) {
        const file = entry.name;
        if (entry.kind !== "file" && entry.kind !== "symlink") continue;
        if (file.startsWith(`prompt-${inst.id}-`) && !keep.has(file)) {
          await this.removeBoundEventLeaf(dir, root, file, entry.identity);
        }
      }
    } catch {
      /* The events directory can be absent. */
    }
  }

  /**
   * The settled checkpoint (WORLDLINES §6.3): quiet window, capture,
   * generation check, atomic acknowledgement. Attaches the settled state
   * to the open run.
   */
  private async handleCheckpointRequest(
    inst: AgentTerminalInstance,
    requestId: string,
    kind: string,
    entryId: string,
    expected?: PtyRendererSendTarget | null,
  ): Promise<void> {
    if (!requestId) return;
    const rejectCheckpoint = (error: string): void => {
      const run = inst.currentRun;
      if (kind === "settled" && run && !run.settledAt) {
        run.replayable = false;
        run.reason = `settled checkpoint failed: ${error}`;
        run.settledAt = Date.now();
        inst.currentRun = null;
        this.pushTimeline(inst, {
          t: "agent_settled", ts: run.settledAt, stateId: null,
          entryId: entryId || null, model: run.model, runStartStateId: run.startStateId,
        }, expected);
        this.send("worldline:runs-changed", { terminalId: inst.id }, expected);
      }
      this.setRecorderState(inst, "degraded", expected, error.slice(0, 160));
      this.writeAck(inst.id, requestId, { ok: false, error });
    };
    const ws = this.workspaceOfTerminal(inst);
    if (!ws || (!ws.lastStateCommit && !ws.primary)) {
      rejectCheckpoint("recording is not available");
      return;
    }
    const checkpointOwner = this.projectOfTerminal(inst.id);
    let store: SnapshotStore | null | undefined;
    try {
      store = await checkpointOwner?.storePromise;
    } catch (err) {
      rejectCheckpoint(err instanceof Error ? err.message : String(err));
      return;
    }
    if (!store) {
      rejectCheckpoint("recording is not available");
      return;
    }
    const leaseRequester = `checkpoint:${inst.id}:${requestId}`;
    const lease = await this.acquireWriteLease(ws.id, leaseRequester, 8000);
    if (!lease.ok) {
      rejectCheckpoint(lease.error ?? "the workspace is busy");
      return;
    }
    // The preflight's race shape: the capture has an overall deadline so a
    // wedged core stalls one terminal's sidecar queue for seconds, not
    // forever. On timeout the in-flight capture keeps the lease until it
    // returns (it must not hold the sidecar queue meanwhile), so the
    // finally below must not release it early.
    let releaseOnExit = true;
    try {
      const capturePromise = this.captureStable(store, ws, { root: ws.root, gitDir: ws.primary ? store.sourceGitDir : join(ws.root, ".git") });
      const captured = await Promise.race([
        capturePromise.then((state) => ({ ok: true as const, state })),
        new Promise<{ ok: false }>((resolve) => {
          setTimeout(() => resolve({ ok: false }), CHECKPOINT_CAPTURE_TIMEOUT_MS);
        }),
      ]);
      if (!captured.ok) {
        releaseOnExit = false;
        rejectCheckpoint("checkpoint capture timed out");
        this.trackRecordingTask(capturePromise.then(
          () => undefined,
          () => undefined,
        ).then(() => {
          this.releaseWriteLease(ws.id, leaseRequester);
        }));
        return;
      }
      const state = captured.state;
      this.setWorkspaceState(ws, state.commit);
      if (!ws.primary) await checkpointOwner?.worldlines?.updateHeadState(inst.id, state.commit);
      this.writeAck(inst.id, requestId, { ok: true, stateId: state.commit });
      if (kind === "settled" && inst.currentRun && !inst.currentRun.settledAt) {
        const settledRun = inst.currentRun;
        const runStartStateId = settledRun.startStateId;
        const model = settledRun.model;
        // Session-branch copy can outlive the sidecar ack. Do not hold the
        // tailer's in-flight slot (and producer backpressure) on it.
        this.trackRecordingTask((async () => {
          await this.finalizeRun(inst, state, entryId, expected);
          this.pushTimeline(inst, {
            t: "agent_settled",
            // Session copying delays publication, not the run's actual end.
            ts: settledRun.settledAt!,
            stateId: state.commit,
            entryId: entryId || null,
            model,
            runStartStateId,
          }, expected);
        })());
      }
    } catch (err) {
      rejectCheckpoint(err instanceof Error ? err.message : String(err));
    } finally {
      if (releaseOnExit) this.releaseWriteLease(ws.id, leaseRequester);
    }
  }

  /**
   * Capture only after the watcher reports a debounced idle boundary, then
   * reject any raw activity or generation change across capture. Two bounded
   * attempts prevent a continuously changing source from waiting forever.
   */
  private async captureStable(store: SnapshotStore, ws: WorkspaceState, source: { root: string; gitDir: string }): Promise<SourceState> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const watcher = ws.watcher;
      if (!watcher) throw new Error("source watcher is not available");
      const idleRevision = await watcher.waitForIdle(CHECKPOINT_IDLE_WAIT_MS);
      if (idleRevision === null) continue;
      const gen = ws.generation;
      if ((ws.retainedBlobBytes ?? 0) > 256 * 1024 * 1024) {
        throw new Error("the retained-blob budget is exhausted");
      }
      const state = await store.capture(await gitHead(ws.root), ws.lastStateCommit ?? null, {}, {}, source);
      ws.retainedBlobBytes = (ws.retainedBlobBytes ?? 0) + state.newBlobBytes;
      if (ws.generation === gen && ws.watcher === watcher && watcher.isIdleAt(idleRevision)) {
        this.invalidateWorkspaceVerify(ws, "Source capture differs from the recorded test run", state.tree);
        return state;
      }
      await this.releaseStateIfUnused(state.commit, undefined, undefined, this.projectOfWorkspace(ws.id));
    }
    throw new Error("the source changed during capture");
  }

  // -------------------------------------------------- fork any moment ----

  private static readonly MAX_FORK_POINTS = 100;
  private static readonly MAX_PROGRESS_PATHS = 8;



  private addPendingHint(inst: AgentTerminalInstance, relPath: string): void {
    if (inst.pendingHints.has(relPath)) return;
    if (inst.pendingHints.size >= TerminaApp.MAX_PENDING_HINTS) {
      const oldest = inst.pendingHints.values().next().value;
      if (oldest !== undefined) inst.pendingHints.delete(oldest);
    }
    inst.pendingHints.add(relPath);
  }

  /** Debounce a moment capture: sibling tools coalesce into one state. */
  private scheduleMomentCapture(inst: AgentTerminalInstance, expected?: PtyRendererSendTarget | null): void {
    void this.finishUnmatchedTimelineWriteSnapshots(inst);
    if (!inst.currentRun) return;
    const ws = this.workspaceOfTerminal(inst);
    // Candidate workspaces record moments too (nested worldlines): their
    // chain was seeded with the root base at creation.
    if (!ws || (!ws.primary && !ws.lastStateCommit)) return;
    if (inst.captureTimer) clearTimeout(inst.captureTimer);
    inst.captureTimer = setTimeout(() => {
      inst.captureTimer = null;
      if (this.disposed || this.projectIsSwitching(this.projectOfTerminal(inst.id)?.id)) return;
      const rendererTarget = expected === undefined ? this.captureRendererSendTarget() : expected;
      this.trackRecordingTask(this.runMomentCapture(inst, ws, rendererTarget));
    }, 200);
  }

  /**
   * One incremental capture for the dots since the last one. The watcher
   * hints are the delta; the watcher cache reconciles missed events.
   * Queue is per workspace: later terminals wait and the next job drains
   * every sibling's hints so two incrementals never share a parent.
   */
  private runMomentCapture(
    inst: AgentTerminalInstance,
    ws: WorkspaceState,
    expected?: PtyRendererSendTarget | null,
  ): Promise<void> {
    const previous = ws.momentCapturePromise ?? Promise.resolve();
    let current: Promise<void>;
    current = previous
      .catch(() => undefined)
      .then(() => this.captureMomentNow(inst, ws, expected))
      .finally(() => {
        if (ws.momentCapturePromise === current) ws.momentCapturePromise = null;
      });
    ws.momentCapturePromise = current;
    return current;
  }

  private async captureMomentNow(
    inst: AgentTerminalInstance,
    ws: WorkspaceState,
    expected?: PtyRendererSendTarget | null,
  ): Promise<void> {
    const members = this.terminalsOnWorkspace(ws);
    if (!members.some((member) => member.id === inst.id)
      && (!inst.closed || inst.momentDots.length > 0 || inst.pendingHints.size > 0)) {
      members.push(inst);
    }
    const hasWork = members.some((member) => member.momentDots.length > 0 || member.pendingHints.size > 0);
    if (!hasWork) return;
    const momentOwner = this.projectOfTerminal(inst.id) ?? this.projectOfWorkspace(ws.id);
    const store = await momentOwner?.storePromise;
    if (!store || (!ws.lastStateCommit && !ws.primary)) {
      for (const member of members) {
        if (member.momentDots.length > 0 || member.pendingHints.size > 0) {
          this.setRecorderState(member, "paused", expected);
        }
      }
      return;
    }
    // The retained-blob budget (WORLDLINES §9): pause recording beyond it.
    if ((ws.retainedBlobBytes ?? 0) > 256 * 1024 * 1024) {
      for (const member of members) {
        if (member.momentDots.length === 0 && member.pendingHints.size === 0) continue;
        member.pendingHints.clear();
        member.momentDots = [];
        this.setRecorderState(member, "budget", expected);
      }
      return;
    }
    // Promote (and other writers) hold this lease while the tree is torn.
    // Bail rather than snapshot a tree another writer owns. Dots and hints
    // stay on their terminals for the next queued job.
    const leaseRequester = `moment:${ws.id}`;
    if (ws.writerId !== null && ws.writerId !== leaseRequester) {
      return;
    }
    const lease = await this.acquireWriteLease(ws.id, leaseRequester, 0);
    if (!lease.ok) {
      return;
    }
    const jobs: Array<{ inst: AgentTerminalInstance; batch: TimelineEvent[]; hints: string[] }> = [];
    const hints = new Set<string>();
    try {
      for (const member of this.terminalsOnWorkspace(ws)) {
        if (member.momentDots.length === 0 && member.pendingHints.size === 0) continue;
        const hintList = [...member.pendingHints];
        jobs.push({ inst: member, batch: member.momentDots, hints: hintList });
        member.momentDots = [];
        member.pendingHints.clear();
        for (const hint of hintList) hints.add(hint);
      }
      if (!jobs.some((job) => job.inst.id === inst.id)
        && (inst.momentDots.length > 0 || inst.pendingHints.size > 0)) {
        const hintList = [...inst.pendingHints];
        jobs.push({ inst, batch: inst.momentDots, hints: hintList });
        inst.momentDots = [];
        inst.pendingHints.clear();
        for (const hint of hintList) hints.add(hint);
      }
      if (jobs.length === 0) return;
      // Reconcile: the watcher's precomputed blob oids catch changes the
      // hints missed. Shipping hashes instead of contents keeps the request
      // small and skips a re-hash of the whole cache per capture. Bound the
      // walk so a huge cache cannot stall the capture.
      const oids = ws.watcher?.lastOids;
      const reconcile: Array<{ relPath: string; oid: string }> = [];
      // ProjectWatcher stores canonical absolute paths. Resolve the workspace
      // root once for this bounded walk instead of realpath'ing it for every
      // cached file.
      const canonicalRoot = await this.canonicalPath(ws.root);
      let walked = 0;
      for (const [path, pair] of oids ?? []) {
        if (walked >= 2000) break;
        walked++;
        const rel = relative(canonicalRoot, path);
        if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
        if (hints.has(rel)) continue;
        if (this.ignoredSegmentIn(rel)) continue;
        reconcile.push({ relPath: rel, oid: store.objectFormat === "sha256" ? pair.sha256 : pair.sha1 });
      }
      try {
        // A candidate workspace captures its OWN tree (the source override).
        const source = ws.primary ? undefined : { root: ws.root, gitDir: (await gitCommonDir(ws.root)) ?? ws.root };
        const parent = ws.lastStateCommit;
        const state = parent
          ? await store.captureIncremental(parent, [...hints], reconcile, {}, {}, source)
          : await store.capture(await gitHead(ws.root), null);
        // The capture timer can fire before the watcher's debounced change
        // lands: hints name the paths but the bytes are not on disk yet, so
        // the incremental returns the parent. Stamping that parent would
        // freeze the write out of the dots. Likewise when the watcher still
        // has queued work, more writes are about to land. Restore and retry
        // instead — bounded, so a genuinely unchanged tree still settles.
        // (A delete-only capture mints a new commit with pathCount 0, so the
        // parent comparison — not pathCount — is the empty signal.)
        const watcher = ws.watcher;
        const watcherStats = watcher && !watcher.isPaused() ? watcher.queueStats() : null;
        const watcherSettled = !watcher
          || (watcherStats !== null && watcherStats.pendingItems === 0 && watcherStats.inFlight === 0);
        if (parent !== null && ((hints.size > 0 && state.commit === parent) || !watcherSettled)) {
          ws.momentUnsettledRetries = (ws.momentUnsettledRetries ?? 0) + 1;
          if (ws.momentUnsettledRetries <= 2) {
            for (const job of jobs) {
              job.inst.momentDots = [...job.batch, ...job.inst.momentDots];
              for (const hint of job.hints) this.addPendingHint(job.inst, hint);
            }
            let rescheduled = false;
            for (const job of jobs) {
              if (!job.inst.currentRun) continue;
              this.scheduleMomentCapture(job.inst, expected);
              rescheduled = true;
            }
            if (!rescheduled) this.scheduleMomentCapture(inst, expected);
            return;
          }
        }
        ws.momentUnsettledRetries = 0;
        this.setWorkspaceState(ws, state.commit);
        if (!parent) ws.lastReseedMs = Date.now();
        ws.retainedBlobBytes = (ws.retainedBlobBytes ?? 0) + state.newBlobBytes;
        if (!ws.primary) {
          for (const job of jobs) {
            await momentOwner?.worldlines?.updateHeadState(job.inst.id, state.commit);
          }
        }
        for (const job of jobs) {
          this.attachMomentState(job.inst, state.commit, job.batch, expected);
          this.setRecorderState(job.inst, "ready", expected);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[main] moment capture failed: ${message}`);
        // A dangling base (rebuilt store) fails every incremental capture
        // forever. Re-seed primary workspaces with one full capture, at most
        // once a minute; candidates keep their creation-seeded chain.
        if (ws.primary && Date.now() - ws.lastReseedMs > 60_000) {
          try {
            const reseeded = await store.capture(await gitHead(ws.root), null);
            this.setWorkspaceState(ws, reseeded.commit);
            ws.lastReseedMs = Date.now();
            for (const job of jobs) {
              this.attachMomentState(job.inst, reseeded.commit, job.batch, expected);
              this.setRecorderState(job.inst, "ready", expected);
            }
            return;
          } catch (reseedErr) {
            console.warn(`[main] moment reseed failed: ${reseedErr instanceof Error ? reseedErr.message : String(reseedErr)}`);
          }
        }
        // Keep the batch so a later lease-release or tool event can retry.
        for (const job of jobs) {
          job.inst.momentDots = [...job.batch, ...job.inst.momentDots];
          for (const hint of job.hints) this.addPendingHint(job.inst, hint);
          this.setRecorderState(job.inst, "degraded", expected, message.slice(0, 160));
        }
      }
    } finally {
      this.releaseWriteLease(ws.id, leaseRequester);
    }
  }

  /** Attach the captured state to every dot of the batch and push it. */
  private attachMomentState(
    inst: AgentTerminalInstance,
    stateId: string,
    batch = inst.momentDots,
    expected?: PtyRendererSendTarget | null,
  ): void {
    if (batch === inst.momentDots) inst.momentDots = [];
    const liveSeqs = new Set(inst.timeline.map((event) => event.seq));
    const liveBatch = batch.filter((event) => liveSeqs.has(event.seq));
    for (const ev of liveBatch) {
      ev.stateId = stateId;
      if (ev.runStartStateId === undefined) ev.runStartStateId = inst.currentRun?.startStateId ?? null;
    }
    this.evictForkPoints(inst, expected);
    for (const ev of liveBatch) {
      if (!ev.entryId || !ev.stateId || ev.evicted) continue;
      const pub = { ...ev };
      delete (pub as Partial<TimelineEvent>).content;
      this.send("timeline:event", { terminalId: inst.id, event: pub }, expected);
    }
  }

  /**
   * Budget: keep at most 100 forkable points per terminal. Evicted dots
   * lose their dots and their store states together.
   */
  private evictForkPoints(inst: AgentTerminalInstance, expected?: PtyRendererSendTarget | null): void {
    const forkable = inst.timeline.filter((e) => e.stateId);
    if (forkable.length <= TerminaApp.MAX_FORK_POINTS) return;
    let excess = forkable.length - TerminaApp.MAX_FORK_POINTS;
    const evicted: number[] = [];
    for (const e of inst.timeline) {
      if (excess <= 0) break;
      if (!e.stateId) continue;
      excess--;
      evicted.push(e.seq);
      const evictedState = e.stateId;
      if (evictedState) void this.releaseStateIfUnused(evictedState, inst.id, e.seq, this.projectOfTerminal(inst.id));
      e.stateId = null;
      e.evicted = true;
    }
    if (evicted.length > 0) {
      this.send("timeline:evict", { terminalId: inst.id, seqs: evicted }, expected);
      this.setRecorderState(inst, "budget", expected);
    }
  }

  /** Push the recorder state label (WORLDLINES §6). */
  private setRecorderState(inst: AgentTerminalInstance, state: RecorderState, expected?: PtyRendererSendTarget | null, detail?: string | null): void {
    // A successful capture does not restore earlier evicted moments.
    if (state === "ready" && inst.timeline.some((event) => event.evicted)) state = "budget";
    if (state === "degraded" && detail !== undefined) inst.recorderDetail = detail;
    if (state !== "degraded") inst.recorderDetail = null;
    // Degraded resends: each failed batch carries the latest error for the
    // tooltip. Other states send once per transition.
    if (inst.recorderState === state && (state !== "degraded" || inst.recorderDetail === inst.lastSentRecorderDetail)) return;
    inst.recorderState = state;
    inst.lastSentRecorderDetail = inst.recorderDetail;
    this.send("timeline:recorder-state", { terminalId: inst.id, state, detail: inst.recorderDetail }, expected);
  }

  private ignoredSegmentIn(rel: string): boolean {
    return rel.split(/[\\/]/).some((seg) => IGNORED_SEGMENTS.has(seg) || seg === ".git");
  }

  /** Attach the settled state, copy the session branch, mark eligibility. */
  private async finalizeRun(
    inst: AgentTerminalInstance,
    state: SourceState,
    entryId: string,
    expected?: PtyRendererSendTarget | null,
  ): Promise<void> {
    const run = inst.currentRun;
    if (!run) return;
    run.settledStateId = state.commit;
    run.settledEntryId = entryId || null;
    run.settledAt = Date.now();
    run.interrupted = inst.interruptedAt !== undefined && inst.interruptedAt > run.startedAt;
    if (run.overlap || this.overlapInWorkspace(run.workspaceId, inst.id)) {
      run.overlap = true;
      run.replayable = false;
      run.reason = "another writer overlapped the same workspace";
    }
    if (run.interrupted) {
      run.replayable = false;
      run.reason = "the run was interrupted";
    }
    if (!run.settledStateId || !run.startStateId) {
      run.replayable = false;
      run.reason = run.reason ?? "the run has no complete source checkpoints";
    }
    // Materialize the session branch into app-private storage.
    if (run.sessionFile) {
      try {
        if (run.engine !== "core") throw new Error("core is the only engine");
        const through = Number(entryId);
        if (!Number.isInteger(through) || through < 1) throw new Error("the settled session address is missing");
        // Core uncertainty is recovery evidence: it lives outside the
        // launch scratch directory, which start() is allowed to remove.
        const reserveBytes = await this.sessionRetention.estimateForkedSessionBytes(run.sessionFile!);
        const transaction = await this.sessionRetention.transact(run.id, (destinationSessionFile, retentionLease) =>
          this.sessionFork.forkCore({
            sourceSessionFile: run.sessionFile!,
            destinationSessionFile,
            throughSeq: through,
            retentionLease,
          }),
          { reserveBytes },
        );
        const target = transaction.destinationSessionFile;
        const forked = transaction.result;
        if (!forked.ok) {
          run.uncertainSessionFile = forked.sessionFile;
          throw new Error(`commit uncertain at ${forked.sessionFile}: ${forked.error}`);
        }
        run.sessionBranchFile = target;
      } catch (err) {
        run.replayable = false;
        run.reason = `could not copy the session branch: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    // The run must not leave a live mutating descendant process behind
    // (WORLDLINES §6.5): a background bash would keep writing after the
    // captured settle state. A failed check cannot prove the run clean.
    const descendants = await this.descendantPids(inst.pty.pid);
    if (run.replayable && (descendants === null || descendants.length > 0)) {
      run.replayable = false;
      run.reason = descendants === null ? "the descendant check could not run" : "the run left a live descendant process";
    }
    inst.currentRun = null;
    // The run record is complete now: the renderer refreshes its Fork Run
    // button from this push (the settle timeline event arrives earlier).
    this.send("worldline:runs-changed", { terminalId: inst.id }, expected);
  }

  /** The descendant pids of a process, from one ps snapshot. Null when the
   *  check cannot run. */
  private async descendantPids(pid: number): Promise<number[] | null> {
    try {
      const out = await new Promise<string>((resolvePromise, reject) => {
        execFile("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", maxBuffer: 1024 * 1024 }, (err, stdout) => {
          if (err) reject(err);
          else resolvePromise(stdout);
        });
      });
      const children = new Map<number, number[]>();
      for (const line of out.split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)/.exec(line);
        if (!m) continue;
        const p = Number(m[1]);
        const pp = Number(m[2]);
        const list = children.get(pp) ?? [];
        list.push(p);
        children.set(pp, list);
      }
      const outPids: number[] = [];
      const stack = [pid];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        for (const child of children.get(cur) ?? []) {
          outPids.push(child);
          stack.push(child);
        }
      }
      return outPids;
    } catch {
      return null;
    }
  }

  /**
   * A terminal that exits mid-run never settles. Mark the open run.
   */
  private closeRunOnExit(inst: AgentTerminalInstance): void {
    const run = inst.currentRun;
    if (run && !run.settledAt) {
      run.replayable = false;
      run.reason = "the terminal exited mid-run";
      run.settledAt = Date.now();
      inst.currentRun = null;
    }
  }

  private async toolSnapshot(
    inst: AgentTerminalInstance,
    path: string,
    toolName: string,
    edits: unknown,
    ev: Omit<TimelineEvent, "seq" | "ts">,
  ): Promise<{ content?: string; status?: "created" | "modified" }> {
    const status = toolName === "write" ? await this.classifyWrite(path) : "modified";
    // Claim the imminent watcher change. Set the marker in every branch so
    // the write-without-cache path also claims the change event.
    inst.lastToolAt.set(path, Date.now());
    if (inst.lastToolAt.size > 64) {
      const cutoff = Date.now() - TOOL_CHANGE_DEDUP_MS;
      for (const [p, at] of inst.lastToolAt) {
        if (at < cutoff) inst.lastToolAt.delete(p);
      }
    }
    if (toolName === "edit" || toolName === "apply_patch") {
      const base = inst.runSnapshots.get(path) ?? this.preRunContent(inst, path) ?? "";
      const content = this.applyEdits(base, edits);
      this.setRunSnapshot(inst, path, content);
      return content.length > MAX_SNAPSHOT_SIZE ? { status } : { content, status };
    }
    // write / create_file: prefer the watcher cache. A miss waits for the
    // watcher or tool_end — getTimelineContent awaits that ready signal.
    const cached = this.workspaceOfTerminal(inst)?.watcher?.lastContents.get(path);
    if (cached !== undefined) {
      this.setRunSnapshot(inst, path, cached);
      return cached.length > MAX_SNAPSHOT_SIZE ? { status } : { content: cached, status };
    }
    this.beginTimelineContentFill(ev);
    return { status };
  }

  private beginTimelineContentFill(ev: object): void {
    if (this.timelineContentFills.has(ev)) return;
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    const timer = setTimeout(() => this.expireTimelineContentFill(ev), TIMELINE_CONTENT_WAIT_MS);
    this.timelineContentFills.set(ev, { promise, resolve, timer });
  }

  /** Unblock waiters without dropping the fill so a late tool_end can still read. */
  private expireTimelineContentFill(ev: object): void {
    const pending = this.timelineContentFills.get(ev);
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.resolve();
  }

  private resolveTimelineContentFill(ev: object): void {
    const pending = this.timelineContentFills.get(ev);
    if (!pending) return;
    this.timelineContentFills.delete(ev);
    clearTimeout(pending.timer);
    pending.resolve();
  }

  /** Writes with no toolCallId never match tool_end; finish them on the next moment. */
  private async finishUnmatchedTimelineWriteSnapshots(inst: AgentTerminalInstance): Promise<void> {
    for (let i = inst.timeline.length - 1; i >= 0; i--) {
      const ev = inst.timeline[i]!;
      if (ev.t !== "tool" || !this.timelineContentFills.has(ev)) continue;
      const id = typeof ev.toolCallId === "string" ? ev.toolCallId.trim() : "";
      if (id) continue;
      await this.finishTimelineWriteSnapshot(inst, ev);
    }
  }

  /** Complete a write snapshot when the tool has finished (or the watcher already did). */
  private async finishTimelineWriteSnapshot(inst: AgentTerminalInstance, ev: TimelineEvent): Promise<void> {
    if (!this.timelineContentFills.has(ev)) return;
    if (ev.content !== undefined) {
      this.resolveTimelineContentFill(ev);
      return;
    }
    const path = ev.path;
    if (!path) {
      this.resolveTimelineContentFill(ev);
      return;
    }
    let content = this.workspaceOfTerminal(inst)?.watcher?.lastContents.get(path);
    if (content !== undefined && !this.contentSizeOk(content)) content = undefined;
    if (content === undefined) content = await this.readSnapshotFile(path);
    if (content !== undefined) {
      ev.content = content;
      this.setRunSnapshot(inst, path, content);
    }
    this.resolveTimelineContentFill(ev);
  }

  /** Content of a path before this run's first touch (baseline or cache). */
  private preRunContent(inst: AgentTerminalInstance, path: string): string | null | undefined {
    const b = inst.baselines.get(path);
    if (b !== undefined) return b;
    return this.workspaceOfTerminal(inst)?.watcher?.lastContents.get(path);
  }

  /** Apply edit regions forward (first occurrence, matching the edit tool). */
  private applyEdits(base: string, edits: unknown): string {
    let out = base;
    const list = Array.isArray(edits) ? (edits as Array<{ oldText?: string; newText?: string }>) : [];
    for (const e of list) {
      const oldText = e.oldText ?? "";
      if (!oldText) continue;
      const idx = out.indexOf(oldText);
      if (idx === -1) continue;
      out = out.slice(0, idx) + (e.newText ?? "") + out.slice(idx + oldText.length);
    }
    return out;
  }

  /** Last-tool counts for the Timeline header. Tiny payload. Not ranking. */
  private timelinePrefixOf(inst: AgentTerminalInstance | undefined): TimelinePrefix {
    if (!inst) return { terminalId: "", ok: 0, error: 0, open: 0, activity: { state: "idle", reason: null, intervention: null } };
    let ok = 0;
    let error = 0;
    for (const v of inst.toolOutcomes.values()) {
      if (v === "ok") ok++;
      else error++;
    }
    const activity = activityView(activityFor(this.activityInputs.get(inst.id) ?? emptyActivityInput()));
    return { terminalId: inst.id, ok, error, open: inst.pendingFileTools.size, activity };
  }

  private sendTimelinePrefix(inst: AgentTerminalInstance, expected?: PtyRendererSendTarget | null): void {
    const payload = this.timelinePrefixOf(inst);
    const key = `${payload.ok}:${payload.error}:${payload.open}:${activityKey(payload.activity ?? { state: "idle", reason: null, intervention: null })}`;
    if (inst.lastTimelinePrefixKey === key) return;
    inst.lastTimelinePrefixKey = key;
    this.send("timeline:prefix", payload, expected);
  }

  private foldSidecarActivity(
    inst: AgentTerminalInstance,
    event: SidecarEvent,
    expected?: PtyRendererSendTarget | null,
  ): void {
    const at = Date.now();
    const seq = event.seq;
    switch (event.t) {
      case "preflight_request":
        this.foldActivity(inst, { t: "preflight_request", seq, at }, expected);
        break;
      case "preflight_cancel":
        this.foldActivity(inst, { t: "preflight_cancel", seq, at }, expected);
        break;
      case "prompt":
        this.foldActivity(inst, { t: "prompt", seq, at }, expected);
        break;
      case "agent_start":
        this.foldActivity(inst, { t: "agent_start", seq, at }, expected);
        break;
      case "agent_start_rejected":
        this.foldActivity(inst, { t: "agent_start_rejected", seq, at }, expected);
        break;
      case "intervention_requested":
        if (!inst.closed && !inst.pty.hasExited) {
          this.foldActivity(inst, {
            t: event.t,
            seq,
            at,
            requestId: event.requestId,
            kind: event.kind,
            since: event.since,
            ...(event.promptSummary !== undefined ? { promptSummary: event.promptSummary } : {}),
            ...(event.choices !== undefined ? { choices: event.choices } : {}),
            ...(event.resolvableRemotely !== undefined ? { resolvableRemotely: event.resolvableRemotely } : {}),
          }, expected);
        }
        break;
      case "intervention_resolved":
        this.foldActivity(inst, { t: event.t, seq, at, requestId: event.requestId }, expected);
        break;
      case "agent_settled":
        this.foldActivity(inst, { t: "agent_settled", seq, at, error: event.error ?? null }, expected);
        break;
      case "tool":
        this.foldActivity(inst, { t: "tool", seq, at, target: activityToolTarget(event.toolCallId, event.path) }, expected);
        break;
      case "tool_end":
        this.foldActivity(inst, {
          t: "tool_end",
          seq,
          at,
          target: activityToolTarget(event.toolCallId),
          isError: event.isError === true,
        }, expected);
        break;
      default:
        break;
    }
  }

  private async ensureExternalHooks(): Promise<{ server: HookServer; socketPath: string }> {
    if (this.externalHooks) return this.externalHooks;
    const socketPath = hookSocketPath(this.userDataDir);
    const server = new HookServer((message) => this.ingestExternalHook(message));
    await server.listen(socketPath);
    this.externalHooks = { server, socketPath };
    return this.externalHooks;
  }

  private ingestExternalHook(message: HookMessage): void {
    try {
      const inst = this.runtime.get(message.terminalId);
      const cli = inst?.externalCli ?? message.cli;
      if (!inst?.observesExternalHooks || !cli || inst.generation !== message.generation || inst.closed || inst.pty.hasExited) return;
      const at = Date.now();
      const observed = observeHookWire(message);
      for (const signal of hookActivitySignals(cli, observed, ++inst.externalActivitySeq, at)) {
        this.foldActivity(inst, signal);
      }
      // Only a tab launched as this CLI reopens it; a CLI typed into a shell
      // stays a shell on restore, and another CLI run as a tool inside the tab
      // reports its own conversation. /clear or a resume picker can switch ids.
      const sessionId = inst.externalCli && message.cli === inst.externalCli
        ? hookSessionId(inst.externalCli, observed) : null;
      if (sessionId && sessionId !== inst.externalSessionId) {
        inst.externalSessionId = sessionId;
        const owner = this.projectOfTerminal(inst.id);
        if (inst.persist && owner && !this.projectIsSwitching(owner.id)) this.saveTerminalRoster(owner);
      }
    } catch {
      /* A bad hook must not throw out of the socket server. */
    }
  }

  /** Safe notification identity: project name and terminal id only. */
  private attentionSource(terminalId: string): AttentionSource {
    const project = this.projectOfTerminal(terminalId);
    return {
      terminalId,
      projectId: project?.id ?? null,
      projectName: project ? basename(project.cwd) || project.cwd : null,
    };
  }

  private foldActivity(
    inst: AgentTerminalInstance,
    event: ActivitySignal,
    expected?: PtyRendererSendTarget | null,
  ): void {
    if (inst.type !== "agent" && !inst.observesExternalHooks) return;
    const next = applyActivityEvent(this.activityInputs.get(inst.id) ?? emptyActivityInput(), event);
    this.activityInputs.set(inst.id, next);
    const view = activityView(activityFor(next));
    const key = activityKey(view);
    if (this.lastActivityKey.get(inst.id) === key) return;
    this.lastActivityKey.set(inst.id, key);
    // A deliberate close is not an attention moment; an unexpected exit is.
    if (!inst.closed && !this.disposed) this.attentionNotifier.noteActivity(this.attentionSource(inst.id), view);
    this.companionServer?.notifyChange();
    this.sendTimelinePrefix(inst, expected);
    this.sendInstances(expected);
  }

  private bindSidecarHold(tailer: SidecarTailer): void {
    tailer.onHold = (terminalId, held) => {
      const inst = this.runtime.get(terminalId);
      if (!inst) return;
      this.foldActivity(inst, { t: "sidecar_hold", seq: inst.timelineSeq, at: Date.now(), held });
    };
  }

  private isNewCommand(text: string): boolean {
    const t = text.trim();
    return t === "/clear" || t.startsWith("/clear ") || t === "/new" || t.startsWith("/new ");
  }

  /** Track only interactive-sized input for /clear (/new alias) detection. Bulk input is a
   * paste, not a slash command, and must not synchronously split/scan MBs. */
  private trackNewCommandInput(id: string, data: string): void {
    if (data.length > 1024 || data.includes("\x1b[200~")) {
      this.newCommandBuffers.set(id, "");
      return;
    }
    const buf = (this.newCommandBuffers.get(id) ?? "") + data;
    if (buf.includes("\r") || buf.includes("\n")) {
      const lines = buf.split(/\r|\n/);
      this.newCommandBuffers.set(id, (lines.pop() ?? "").slice(-200));
      for (const line of lines) {
        if (this.isNewCommand(line)) {
          void this.clearForNewSession(id).catch((err) => {
            console.warn(`[main] session clear failed: ${(err as Error)?.message ?? err}`);
          });
          break;
        }
      }
      return;
    }
    this.newCommandBuffers.set(id, buf.slice(-200));
  }

  /**
   * Reset session-scoped state for a slash-command reset (/clear, alias /new). The
   * timeline, plan, and worldline comparisons reflect the abandoned run;\n   * the workspace source and modified files reflect real disk changes and\n   * persist.\n   */
  private async clearForNewSession(terminalId: string, expected?: PtyRendererSendTarget | null): Promise<void> {
    const inst = this.runtime.get(terminalId);
    if (!inst) return;
    // A fresh session orphans the owner's background runs: terminate them.
    // Their killed-result notes still land in the mailbox so the new
    // session sees what happened instead of waiting on dead runs.
    this.subagents.killOwner(terminalId, "terminal cleared");
    // Cancel spawns that have not launched yet: a sidecar record queued
    // just before this clear would otherwise launch into the new session.
    // (A clear landing between the host's task read and child launch stays
    // a visible, attributable stray — accepted, not silent.)
    try {
      for (const name of await readdir(this.eventsDirOf(inst))) {
        if (name.startsWith(`subagent-${terminalId}-`) && name.endsWith(".task.json")) {
          await this.removeEventLeaf(inst, name).catch(() => undefined);
        }
      }
    } catch {
      /* Best-effort pre-launch cancellation. */
    }
    // Timeline: drop every dot and release its captured state.
    for (const ev of inst.timeline) {
      this.resolveTimelineContentFill(ev);
      if (ev.stateId) void this.releaseStateIfUnused(ev.stateId, terminalId, ev.seq, this.projectOfTerminal(terminalId));
    }
    inst.timeline = [];
    inst.momentDots = [];
    if (inst.captureTimer) { clearTimeout(inst.captureTimer); inst.captureTimer = null; }
    inst.pendingHints.clear();
    inst.lastToolAt.clear();
    inst.runSnapshots.clear();
    inst.runSnapshotBytes = 0;
    inst.lastTimelinePrefixKey = "";
    this.activityInputs.set(inst.id, emptyActivityInput());
    this.lastActivityKey.delete(inst.id);
    this.send("timeline:clear", { terminalId }, expected);
    this.sendTimelinePrefix(inst, expected);
    this.sendInstances(expected);
    // Plan: fresh board for the new session.
    inst.plan = [];
    inst.touched = new Set();
    inst.pendingFileTools.clear();
    inst.toolOutcomes.clear();
    this.sendPlan(inst, expected);
    // /clear is the explicit board reset: imported GitHub tasks must not
    // survive it, so persist the emptied plan too.
    this.savePlanRoster?.(inst);
    // The open run is abandoned by /clear. Mark it non-replayable so a later
    // token-less agent_start does not treat it as a retry.
    if (inst.currentRun && !inst.currentRun.settledAt) {
      inst.currentRun.replayable = false;
      inst.currentRun.reason = inst.currentRun.reason ?? "session reset by /clear";
      inst.currentRun = null;
    }
    // The staged prompt belongs to the abandoned session: without this it
    // becomes the next run's prompt. The old verify verdict is stale too.
    inst.pendingPrompt = null;
    inst.verify = { state: "untested", command: null, summary: null };
    inst.verifyOutput = null;
    this.writeVerifyContext(inst);
    this.setVerifyState(terminalId, inst.verify, expected);
    // Modified files and their original baselines intentionally survive /clear:
    // they describe real workspace changes still present on disk. The next
    // agent_start refreshes baselines only for files not already in the list.
    const ws = this.workspaceOfTerminal(inst);
    if (ws) this.clearUserEdits(ws);
    this.clearMailbox(terminalId);
    // Worldlines: discard every live comparison of this project.
    const project = this.projectOfTerminal(terminalId);
    if (project?.worldlines) {
      const ids = [...new Set(project.worldlines.list().filter((s) => s.role !== "session").map((s) => s.comparisonId))];
      for (const id of ids) void project.worldlines.discard(id).catch(() => undefined);
    }
  }

  /**
   * The run-start state of a moment. Prefer the stamp taken when the dot
   * joined the capture batch. Do not use the live currentRun: a later
   * agent_start would make old dots diff against the new run.
   */
  private startStateForMoment(inst: AgentTerminalInstance, ev: TimelineEvent): string | null {
    if (ev.runStartStateId) return ev.runStartStateId;
    if (ev.runStartStateId === null) return null;
    const run = this.projectOfTerminal(inst.id)?.worldlines?.runCovering(inst.id, ev.ts);
    return run?.startStateId ?? null;
  }

  /** On-demand source diff of one forkable moment. Never from the sidecar handler. */
  private async timelineProgress(terminalId: string, seq: number): Promise<TimelineProgress> {
    const fail = (): TimelineProgress => ({ ok: false, seq });
    const inst = this.runtime.get(terminalId);
    const ev = inst?.timeline.find((e) => e.seq === seq);
    if (!inst || !ev?.stateId || ev.evicted) return fail();
    const base = this.startStateForMoment(inst, ev);
    if (!base) return fail();
    if (base === ev.stateId) {
      return { ok: true, seq, files: 0, created: 0, modified: 0, deleted: 0, paths: [] };
    }
    const project = this.projectOfTerminal(terminalId);
    const store = await project?.storePromise;
    if (
      !store ||
      this.disposed ||
      this.projectIsSwitching(project?.id) ||
      this.runtime.get(terminalId) !== inst
    ) {
      return fail();
    }
    const still = inst.timeline.find((e) => e.seq === seq);
    if (!still?.stateId || still.evicted || still.stateId !== ev.stateId) return fail();
    try {
      const changes = await store.diffTree(base, ev.stateId);
      let created = 0;
      let modified = 0;
      let deleted = 0;
      for (const c of changes) {
        if (c.status === "created") created++;
        else if (c.status === "deleted") deleted++;
        else modified++;
      }
      return {
        ok: true,
        seq,
        files: changes.length,
        created,
        modified,
        deleted,
        paths: changes.slice(0, TerminaApp.MAX_PROGRESS_PATHS).map((c) => c.relPath),
      };
    } catch {
      return fail();
    }
  }

  /** Append a timeline point, keep caps, push a CONTENT-FREE event to the
   *  renderer (snapshots are fetched on demand when a dot is clicked, so the
   *  strip and IPC stay light). Tool and change dots join the open batch and
   *  receive their captured source state with the next moment capture.
   *  Mutate the passed event object so a delayed fill can find it by
   *  reference in the timeline array. */
  private pushTimeline(
    inst: AgentTerminalInstance,
    ev: Omit<TimelineEvent, "seq" | "ts"> & { ts?: number },
    expected?: PtyRendererSendTarget | null,
  ): TimelineEvent {
    const event = ev as TimelineEvent;
    event.seq = ++inst.timelineSeq;
    event.ts = ev.ts ?? Date.now();
    inst.timeline.push(event);
    if (inst.timeline.length > MAX_TIMELINE_EVENTS) {
      const removed = inst.timeline.splice(0, inst.timeline.length - MAX_TIMELINE_EVENTS);
      const seqs = removed.map((old) => old.seq);
      const removedSeqs = new Set(seqs);
      inst.momentDots = inst.momentDots.filter((dot) => !removedSeqs.has(dot.seq));
      for (const old of removed) {
        this.resolveTimelineContentFill(old);
        if (old.stateId) void this.releaseStateIfUnused(old.stateId, inst.id, old.seq, this.projectOfTerminal(inst.id));
      }
      // Hidden failed captures still consume the internal cap. Explicitly
      // remove any displaced visible dots so renderer and main cannot diverge.
      this.send("timeline:evict", { terminalId: inst.id, seqs }, expected);
    }
    this.trimTimelineContent(inst);
    if (inst.currentRun && (event.t === "tool" || event.t === "change")) {
      inst.momentDots.push(event);
      if (inst.momentDots.length > MAX_TIMELINE_EVENTS) inst.momentDots.shift();
      event.runStartStateId = inst.currentRun.startStateId;
    }
    if (event.stateId) this.evictForkPoints(inst, expected);
    if (event.stateId && event.entryId && !event.evicted) {
      const { content: _content, ...pub } = event;
      this.send("timeline:event", { terminalId: inst.id, event: pub }, expected);
    }
    return event;
  }

  /** Keep snapshot memory bounded per terminal: drop content from the OLDEST
   *  events first (the dots remain; clicking them explains why). */
  private trimTimelineContent(inst: AgentTerminalInstance): void {
    let bytes = 0;
    for (const e of inst.timeline) bytes += e.content ? Buffer.byteLength(e.content, "utf8") : 0;
    if (bytes <= MAX_TIMELINE_CONTENT_BYTES) return;
    for (const e of inst.timeline) {
      if (bytes <= MAX_TIMELINE_CONTENT_BYTES) break;
      if (e.content !== undefined) {
        bytes -= Buffer.byteLength(e.content, "utf8");
        e.content = undefined;
      }
    }
  }

  private contentSizeOk(content: string | undefined): boolean {
    return content !== undefined && Buffer.byteLength(content, "utf8") <= MAX_SNAPSHOT_SIZE;
  }

  /** Read one timeline snapshot from disk, or skip when it exceeds the snapshot cap. */
  private async readSnapshotFile(path: string): Promise<string | undefined> {
    try {
      const st = await stat(path);
      if (!st.isFile() || st.size > MAX_SNAPSHOT_SIZE) return undefined;
      const content = await readFile(path, "utf8");
      return this.contentSizeOk(content) ? content : undefined;
    } catch {
      return undefined;
    }
  }

  private async classifyWrite(path: string): Promise<"created" | "modified"> {
    try {
      await stat(path);
      return "modified";
    } catch {
      return "created";
    }
  }

  /**
   * Reconstruct a pre-edit baseline from the file and edit regions
   * (oldText/newText from the tool call) in reverse order. Reverse only the
   * edits that landed on disk: the sidecar event fires at tool start, and
   * the disk content is still the pre-run content until the write lands.
   * Skip pure deletions: reversing one needs the edit position, which the
   * event does not carry. Return null when the file cannot be read.
   */
  private async reconstructBaseline(path: string, edits: unknown): Promise<string | null> {
    try {
      const content = await readFile(path, "utf8");
      const list = Array.isArray(edits) ? (edits as Array<{ oldText?: string; newText?: string }>) : [];
      let base = content;
      for (let i = list.length - 1; i >= 0; i--) {
        const oldText = list[i]?.oldText ?? "";
        const newText = list[i]?.newText ?? "";
        if (!oldText && !newText) continue;
        if (!newText) continue; // no anchor in the current content
        // A pure insertion reverses by removing one occurrence.
        if (!oldText) {
          const idx = base.indexOf(newText);
          if (idx === -1) continue; // not landed yet — keep as-is
          base = base.slice(0, idx) + base.slice(idx + newText.length);
          continue;
        }
        if (!base.includes(newText)) continue; // not landed yet — keep as-is
        // Replace one occurrence. This mirrors the forward first-occurrence rule.
        const idx = base.indexOf(newText);
        base = base.slice(0, idx) + oldText + base.slice(idx + newText.length);
      }
      return base;
    } catch {
      return null;
    }
  }

  private prepareRunBaselines(inst: AgentTerminalInstance): void {
    // A terminal's modified list is cumulative until the user clears it. Keep
    // those files anchored to their first pre-change content across turns.
    // Untouched files are NOT snapshotted here (issue #60): copying the whole
    // watcher cache (up to 5000 files / 64 MB) blocked the main loop at every
    // run start. Baselines are captured on first touch instead — the watcher
    // change carries the pre-change content (authoritative), the edit tool
    // reconstructs from its args, and fillBaselineFromState reads the immutable
    // start-state blob. Each equals the run-start content on first touch.
    const retained = new Map<string, string | null>();
    const retainedStates = new Map<string, string | null>();
    for (const path of inst.modified.keys()) {
      if (inst.baselines.has(path)) {
        retained.set(path, inst.baselines.get(path)!);
        if (inst.baselineStates.has(path)) retainedStates.set(path, inst.baselineStates.get(path) ?? null);
      }
    }

    inst.baselines.clear();
    inst.baselineStates.clear();
    inst.baselineBytes = 0;
    for (const [path, content] of retained) {
      this.setBaseline(inst, path, content, retainedStates.has(path) ? retainedStates.get(path) : undefined);
    }
  }

  /**
   * Remember pre-run content for Change Review. The optional stateId anchors
   * the baseline to a run-start state so revert can restore byte-exact blob
   * bytes; an explicit null keeps the entry unanchored (partial hunk accept)
   * while undefined clears it. A replaced baseline without one keeps no stale
   * anchor.
   */
  private setBaseline(inst: AgentTerminalInstance, path: string, value: string | null, stateId?: string | null): void {
    const previous = inst.baselines.get(path);
    if (previous !== undefined && previous !== null) inst.baselineBytes -= Buffer.byteLength(previous, "utf8");
    inst.baselines.set(path, value);
    if (value !== null) inst.baselineBytes += Buffer.byteLength(value, "utf8");
    if (value === null || stateId === undefined) inst.baselineStates.delete(path);
    else inst.baselineStates.set(path, stateId);
    while (inst.baselines.size > TerminaApp.MAX_BASELINE_FILES || inst.baselineBytes > TerminaApp.MAX_BASELINE_BYTES) {
      const evicted = evictOldest(inst.baselines, inst.baselines.size - 1);
      if (evicted.length === 0) break;
      for (const [oldest, previous] of evicted) {
        if (previous !== null) inst.baselineBytes -= Buffer.byteLength(previous, "utf8");
        inst.baselineStates.delete(oldest);
        inst.reviewStates.delete(oldest);
      }
    }
  }

  private deleteBaseline(inst: AgentTerminalInstance, path: string): void {
    const previous = inst.baselines.get(path);
    if (previous !== undefined && previous !== null) inst.baselineBytes -= Buffer.byteLength(previous, "utf8");
    inst.baselines.delete(path);
    inst.baselineStates.delete(path);
    inst.reviewStates.delete(path);
  }

  private setRunSnapshot(inst: AgentTerminalInstance, path: string, content: string): void {
    const previous = inst.runSnapshots.get(path);
    if (previous !== undefined) inst.runSnapshotBytes -= Buffer.byteLength(previous, "utf8");
    inst.runSnapshots.set(path, content);
    inst.runSnapshotBytes += Buffer.byteLength(content, "utf8");
    while (inst.runSnapshots.size > TerminaApp.MAX_RUN_SNAPSHOTS || inst.runSnapshotBytes > TerminaApp.MAX_RUN_SNAPSHOT_BYTES) {
      const evicted = evictOldest(inst.runSnapshots, inst.runSnapshots.size - 1);
      if (evicted.length === 0) break;
      for (const [, value] of evicted) inst.runSnapshotBytes -= Buffer.byteLength(value, "utf8");
    }
  }

  /** Run one lazy baseline capture and remember it. Change Review waits
   *  for the fill so an early diff open does not show a missing baseline. */
  private fillBaseline(inst: AgentTerminalInstance, path: string, status: "created" | "modified"): Promise<void> {
    const task = this.fillBaselineFromState(inst, path, status)
      .catch((err) => {
        console.warn(`[main] baseline fill failed for ${path}: ${(err as Error).message}`);
      })
      .finally(() => {
        if (inst.baselineFills.get(path) === task) inst.baselineFills.delete(path);
      });
    inst.baselineFills.set(path, task);
    return task;
  }

  private async fillBaselineFromState(inst: AgentTerminalInstance, path: string, status: "created" | "modified"): Promise<void> {
    if (inst.baselines.has(path) || status === "created") {
      if (status === "created" && !inst.baselines.has(path)) this.setBaseline(inst, path, null);
      return;
    }
    const stateId = inst.currentRun?.startStateId;
    const workspace = this.workspaceOfTerminal(inst);
    const store = await this.projectOfTerminal(inst.id)?.storePromise;
    if (!stateId || !workspace || !store) return;
    const relPath = relative(await this.canonicalPath(workspace.root), path);
    if (!relPath || relPath.startsWith("..") || isAbsolute(relPath)) return;
    const content = await store.readBlob(stateId, relPath);
    if (content !== null && content.byteLength <= MAX_OPEN_FILE_SIZE && !inst.baselines.has(path)) {
      this.setBaseline(inst, path, content.toString("utf8"), stateId);
    }
  }

  private setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
    map.set(key, value);
    evictOldest(map, limit);
  }

  /**
   * Diff one watcher transition off the main loop (issue #60). Identical output
   * via the shared line-diff; the session worker computes it while the main loop
   * stays free. Falls back to the sync diff when the worker is unavailable.
   */
  private async computeChangedLines(before: string, after: string): Promise<number[]> {
    try {
      const res = await this.sessionFork.lineDiff({ before, after });
      if (res.ok) return res.lines;
    } catch {
      /* Worker disposed/crashed; fall through to the identical sync diff. */
    }
    return changedLinesInAfter(before, after);
  }

  private async recordModified(inst: AgentTerminalInstance, absPath: string, status: "created" | "modified", fromWatcher = false): Promise<void> {
    const p = await this.canonicalPath(absPath);
    // The first review entry for a file captures pre-run content. Anchor an
    // unanchored baseline to this run start so revert restores byte-exact
    // start-state bytes instead of a UTF-8 string.
    const current = inst.baselines.get(p);
    if (current !== undefined && current !== null && !inst.baselineStates.has(p)) {
      const anchor = inst.currentRun?.startStateId;
      if (anchor) inst.baselineStates.set(p, anchor);
    }
    if (!fromWatcher || this.sourceAdmissions.ownsWrite(inst.id, inst.generation, p)) {
      try { this.setBounded(inst.reviewStates, p, (await readPromotionEntry(p)).state, TerminaApp.MAX_MODIFIED_FILES); }
      catch { inst.reviewStates.delete(p); }
    }
    const existing = inst.modified.get(p);
    if (existing) {
      // Status is relative to the cumulative review baseline, not merely the
      // latest watcher transition. A file created earlier in the session
      // remains "created" when a later turn modifies it again.
      existing.status = inst.baselines.get(p) === null || existing.status === "created" ? "created" : "modified";
    } else {
      const workspace = this.workspaceOfTerminal(inst);
      if (!workspace) return;
      this.setBounded(inst.modified, p, { path: p, relPath: await this.rel(p, workspace.root), status }, TerminaApp.MAX_MODIFIED_FILES);
    }
  }

  private async recordDeleted(
    inst: AgentTerminalInstance,
    absPath: string,
    expected?: PtyRendererSendTarget | null,
    fromWatcher = true,
  ): Promise<void> {
    const p = await this.canonicalPath(absPath);
    const baseline = inst.baselines.get(p);
    if (baseline !== undefined && baseline !== null) {
      if (!fromWatcher || this.sourceAdmissions.ownsWrite(inst.id, inst.generation, p)) {
        try { this.setBounded(inst.reviewStates, p, (await readPromotionEntry(p)).state, TerminaApp.MAX_MODIFIED_FILES); }
        catch { inst.reviewStates.delete(p); }
      }
      // A pre-existing file was deleted and a baseline can restore it: keep
      // the entry so the user can revert.
      const entry = inst.modified.get(p);
      if (entry) {
        entry.status = "deleted";
      } else {
        const workspace = this.workspaceOfTerminal(inst);
        if (!workspace) return;
        this.setBounded(inst.modified, p, { path: p, relPath: await this.rel(p, workspace.root), status: "deleted" }, TerminaApp.MAX_MODIFIED_FILES);
      }
    } else {
      // Nothing to restore (created this run, or no baseline): drop the entry.
      inst.modified.delete(p);
      inst.reviewStates.delete(p);
    }
    this.send("modified:list", { instanceId: inst.id, files: [...inst.modified.values()] }, expected);
  }

  // ------------------------------------------------------------- project -----

  /**
   * Ask the renderer to Save / Discard / Cancel dirty editor buffers.
   * Save reuses flushAll → file:save. Cancel aborts the close or quit.
   */
  async confirmUnsavedEditorBuffers(projectId?: string): Promise<UnsavedConfirmResult> {
    const rendererTarget = this.captureRendererSendTarget();
    return new Promise((resolve) => {
      const requestId = `unsaved-${++this.unsavedSeq}`;
      const timer = setTimeout(() => {
        this.unsavedWaiters.delete(requestId);
        resolve({ ok: false, cancelled: true });
      }, 5 * 60 * 1000);
      this.unsavedWaiters.set(requestId, { resolve, timer });
      const sent = this.send("editor:unsaved-confirm", { requestId, projectId: projectId ?? null }, rendererTarget);
      if (sent) return;
      clearTimeout(timer);
      this.unsavedWaiters.delete(requestId);
      const win = this.win;
      if (win && !win.isDestroyed()) resolve({ ok: false, error: "editor is unavailable" });
      else resolve({ ok: true });
    });
  }

  /** Shared close/quit gate: unsaved buffers, then (project close only) affected work and candidates. Quit does not ask about work. */
  async confirmClose(projectId?: string): Promise<boolean> {
    if (projectId) this.pendingDraftDiscards.delete(projectId);
    const unsaved = await this.confirmUnsavedEditorBuffers(projectId);
    if (!unsaved.ok) return false;
    if (projectId && !(await this.confirmCloseConsequences(projectId))) return false;
    const tokens = unsaved.discardDraftTokens ?? [];
    if (projectId) {
      // A later lease failure must not destroy copies from an aborted close.
      this.pendingDraftDiscards.set(projectId, tokens);
    } else {
      try {
        await this.discardEditorDrafts(tokens);
      } catch (error) {
        console.warn(`[main] recovery copies could not be discarded: ${(error as Error).message}`);
        return false;
      }
    }
    return true;
  }

  private async discardEditorDrafts(tokens: string[], projectId?: string): Promise<void> {
    try {
      await this.editorDraftSession.discard(tokens, projectId);
    } catch (error) {
      this.send("editor:recovery-refresh", { projectId: projectId ?? null, error: (error as Error).message });
      throw error;
    }
  }

  /** Main owns consequence scope. Navigation never uses this teardown gate. */
  private async confirmCloseConsequences(projectId: string): Promise<boolean> {
    const project = this.projects.get(projectId);
    if (!project) return false;
    const wanted = [project];
    const win = this.win;
    const rendererTarget = this.captureRendererSendTarget();
    // macOS can keep work alive without a window; then the confirmation is
    // unparented. An unavailable document in an existing window fails closed.
    if (!rendererTarget && win) return false;
    const windowGeneration = this.rendererWindowGeneration;
    const documentGeneration = this.rendererGeneration;
    const current = (): boolean => !this.disposed
      && wanted.every((owner) => this.projects.get(owner.id) === owner)
      && (rendererTarget
        ? isPtyRendererSendTargetCurrent(this.captureRendererSendTarget(), rendererTarget)
        : this.win === null && this.rendererWindowGeneration === windowGeneration && this.rendererGeneration === documentGeneration);
    const collect = async (): Promise<{ terminals: TerminalCloseImpact[]; candidates: CandidateCloseImpact[] }> => {
      const counts = await Promise.all(wanted.map((owner) => owner.worldlines?.activeCandidates() ?? 0));
      return {
        terminals: [...this.runtime.values()]
          .filter((inst) => !inst.closed && inst.projectId === projectId)
          .map((inst) => this.terminalCloseImpact(inst)),
        candidates: wanted.map((owner, index) => ({
          projectRoot: owner.cwd,
          count: counts[index],
          comparisonIds: owner.worldlines?.list().map((comparison) => comparison.id) ?? [],
        })),
      };
    };
    try {
      const impact = await collect();
      if (!current()) return false;
      const options = closeConfirmation({ kind: "project", root: project.cwd }, impact.terminals, impact.candidates);
      if (!options) return true;
      if (win?.isDestroyed()) return false;
      this.revealWindowForSheet();
      const result = await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
      if (result.response !== 0 || !current()) return false;
      const latest = await collect();
      if (!current()) return false;
      if (JSON.stringify(latest) !== JSON.stringify(impact)) {
        const changed: MessageBoxOptions = {
          type: "warning",
          message: "Work changed while confirming",
          detail: "Nothing was closed. Close again to review the affected work.",
        };
        await (win ? dialog.showMessageBox(win, changed) : dialog.showMessageBox(changed));
        return false;
      }
      return true;
    } catch (error) {
      console.warn(`[main] could not confirm affected work: ${(error as Error).message}`);
      return false;
    }
  }

  /** AppKit attaches a sheet only while this window is ordered front on its space. */
  revealWindowForSheet(): void {
    if (E2E_HIDDEN_WINDOW) return;
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  private openFolder(): Promise<{ cwd: string } | { cancelled: true }> {
    // A fullscreen window that is not the active space starts the open panel
    // and never presents the sheet, and that promise then swallows later
    // Open clicks. Order the window front first; a repeat Open reveals the
    // sheet already in flight.
    this.revealWindowForSheet();
    if (this.folderOpenPromise) return this.folderOpenPromise;
    const promise = this.performOpenFolder();
    this.folderOpenPromise = promise;
    void promise.then(
      () => {
        if (this.folderOpenPromise === promise) this.folderOpenPromise = null;
      },
      () => {
        if (this.folderOpenPromise === promise) this.folderOpenPromise = null;
      },
    );
    return promise;
  }

  private async performOpenFolder(): Promise<{ cwd: string } | { cancelled: true }> {
    const rendererTarget = this.captureRendererSendTarget();
    if (!this.win || this.win.isDestroyed()) return { cancelled: true };
    const result = await dialog.showOpenDialog(this.win, {
      title: "Open a project folder",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return { cancelled: true };
    // Claim the selection slot as soon as the user chooses a folder. Path
    // canonicalization can yield; a later activation/close must fence this
    // request rather than allowing it to reclaim the active project.
    return this.openOrActivateProject(result.filePaths[0], this.beginProjectSelectionAction(), rendererTarget);
  }

  /** Open or reactivate the project at a path (the dialog-free path). */
  async openProjectAt(cwd: string): Promise<{ cwd: string } | { cancelled: true }> {
    if (this.initialRestorePromise) await this.initialRestorePromise;
    const rendererTarget = this.captureRendererSendTarget();
    // Reserve the selection slot before any path I/O. A later open/activate
    // action therefore fences this request even when canonicalPath resolves
    // in the opposite order.
    return this.openOrActivateProject(cwd, this.beginProjectSelectionAction(), rendererTarget);
  }

  /** One tab per folder: reactivate an open project, or join an open still in flight. */
  private async openOrActivateProject(
    cwd: string,
    selectionAction: number,
    rendererTarget: PtyRendererSendTarget | null,
  ): Promise<{ cwd: string } | { cancelled: true }> {
    const canonical = await this.canonicalPath(cwd);
    // A second request for the same folder (termina . twice, open-file beside
    // the dialog) must not build a second project on the same roster.
    // Check and register without yielding between them.
    const pending = this.projectOpens.get(canonical);
    if (pending) await pending.catch(() => null);
    for (const existing of this.projects.values()) {
      if (existing.canonicalRoot === canonical) {
        return (await this.activateProject(existing.id, rendererTarget, selectionAction)) ? { cwd } : { cancelled: true };
      }
    }
    const opening = this.openProject(cwd, selectionAction, rendererTarget);
    this.projectOpens.set(canonical, opening);
    try {
      return (await opening) ? { cwd } : { cancelled: true };
    } finally {
      if (this.projectOpens.get(canonical) === opening) this.projectOpens.delete(canonical);
    }
  }

  /** Create a project, start its watcher and store, and activate it. */
  private async openProject(
    cwd: string,
    selectionAction = this.beginProjectSelectionAction(),
    expected?: PtyRendererSendTarget | null,
  ): Promise<ProjectState | null> {
    const rendererTarget = expected === undefined ? this.captureRendererSendTarget() : expected;
    const id = nextProjectId();
    this.switchingProjects.add(id);
    try {
      const canonicalRoot = await this.canonicalPath(cwd);
      const primaryRootInfo = await lstat(canonicalRoot, { bigint: true });
      if (!primaryRootInfo.isDirectory() || primaryRootInfo.isSymbolicLink()) {
        throw new Error("project root is not a real directory");
      }
      // Finish or roll back any pending promotion journal BEFORE the project
      // is registered or its primary watcher starts: a refused journal leaves
      // no half-open tab, and the restored bytes must not attribute to a user
      // edit.
      await recoverPromotionJournals(this.worldsRoot, { primaryRoot: canonicalRoot });
      const sessionKey = await this.projectKeys.keyFor(canonicalRoot);
      const project: ProjectState = {
        id,
        cwd,
        canonicalRoot,
        primaryRootIdentity: { dev: String(primaryRootInfo.dev), ino: String(primaryRootInfo.ino) },
        workspaces: new Map(),
        storePromise: null,
        storeDir: null,
        mineFiles: new Set(),
        mineCommit: Promise.resolve(),
        worldlines: null,
        terminalIds: new Set(),
        unrestoredTerminals: [],
        sessionKey,
        activationGeneration: 0,
      };
      this.projects.set(id, project);
      // Project construction may overlap a newer selection. Only the latest
      // request may claim the active slot and receive a folder push.
      const activationGeneration = this.projectSelectionAction === selectionAction
        ? this.nextProjectActivationGeneration()
        : 0;
      if (activationGeneration > 0) {
        this.activeProjectId = id;
        project.activationGeneration = activationGeneration;
      }
      this.createWorkspace(project, cwd, true);
      await this.loadMineFiles(project);
      await this.initWorldlines(project);
      // Spawn the terminal before folder:opened so the renderer can show
      // that pane when it switches the project view.
      await this.restoreProjectTerminals(project);
      await project.worldlines?.restoreIndependentSessions();
      // A close can select this project as the replacement while its own
      // asynchronous open is still restoring terminals. In that ordering
      // close's immediate folder push has no workspace yet; publish once the
      // workspace exists, using the newer selection epoch rather than the
      // stale open request's action.
      const publishGeneration = activationGeneration > 0
        ? activationGeneration
        : this.activeProjectId === id && project.activationGeneration === this.projectActivationGeneration
          ? project.activationGeneration
          : 0;
      const publishAction = activationGeneration > 0 ? selectionAction : this.projectSelectionAction;
      if (publishGeneration > 0) {
        await this.sendFolderOpened(
          cwd,
          id,
          this.primaryWorkspace(project)?.id ?? "",
          publishGeneration,
          publishAction,
          rendererTarget,
        );
      }
      if (!this.restoringProjects) this.persistOpenProjects();
      return project;
    } finally {
      this.switchingProjects.delete(id);
    }
  }

  /** The displayed work area never replaces the project's primary identity. */
  private displayedWorkspace(project: ProjectState): WorkspaceState | null {
    const activation = this.workspaceActivation;
    if (this.activeProjectId === project.id && activation?.projectId === project.id) {
      return project.workspaces.get(activation.workspaceId) ?? null;
    }
    return this.primaryWorkspace(project);
  }

  /** Switch the renderer to another open project. Nothing is torn down. */
  private async activateProject(
    projectId: string,
    expected?: PtyRendererSendTarget | null,
    expectedSelectionAction?: number,
    workspaceId?: string,
    selection?: { id: string; generation: number },
    intent: "entry" | "context" = "context",
  ): Promise<FolderOpenedPayload | null> {
    const rendererTarget = expected === undefined ? this.captureRendererSendTarget() : expected;
    const project = this.projects.get(projectId);
    if (!project || this.projectIsSwitching(projectId)) return null;
    const workspace = intent === "entry" ? this.primaryWorkspace(project)
      : workspaceId ? project.workspaces.get(workspaceId) : this.displayedWorkspace(project);
    if (!workspace) return null;
    const selectionAction = expectedSelectionAction ?? this.beginProjectSelectionAction();
    if (expectedSelectionAction !== undefined && this.projectSelectionAction !== expectedSelectionAction) return null;
    const activationGeneration = this.nextProjectActivationGeneration();
    this.activeProjectId = projectId;
    project.activationGeneration = activationGeneration;
    const sent = await this.sendFolderOpened(
      workspace.primary ? project.cwd : workspace.root,
      project.id,
      workspace.id,
      activationGeneration,
      selectionAction,
      rendererTarget,
      selection,
      intent,
    );
    if (sent) void this.persistOpenProjects();
    return sent;
  }

  /** Select only admitted terminals; activity notifications never call this policy. */
  private projectNavigationTerminal(project: ProjectState, intent: "entry" | "context", workspaceId: string): AgentTerminalInstance | null {
    const selected = intent === "context" ? this.selectedTerminal() : null;
    if (selected?.projectId === project.id && selected.workspaceId === workspaceId) return selected;
    const choices = [];
    for (const inst of this.runtime.values()) {
      if (inst.projectId !== project.id || inst.closed || inst.pty.hasExited
        || (intent === "context" && inst.workspaceId !== workspaceId) || !this.workspaceOfTerminal(inst)) continue;
      choices.push({ id: inst.id, generation: inst.generation,
        intervention: inst.type === "agent" ? this.activityInputs.get(inst.id)?.intervention ?? null : null });
    }
    const choice = chooseProjectTerminal(choices, project.lastTerminal, intent);
    return choice ? this.runtime.get(choice.id) ?? null : null;
  }

  /** Push folder:opened with a login hint flag. The renderer never reads auth.json. */
  private sendFolderOpened(
    cwd: string,
    projectId: string,
    workspaceId: string,
    activationGeneration: number,
    selectionAction = this.projectSelectionAction,
    expected?: PtyRendererSendTarget | null,
    selection?: { id: string; generation: number },
    intent: "entry" | "context" = "context",
  ): Promise<FolderOpenedPayload | null> {
    const rendererTarget = expected === undefined ? this.captureRendererSendTarget() : expected;
    const project = this.projects.get(projectId);
    let workspace = project?.workspaces.get(workspaceId);
    let workspaceRoot = workspace?.root;
    let terminal = selection ? this.runtime.get(selection.id) : null;
    const primary = project ? this.primaryWorkspace(project) : null;
    const current = (requested?: { id: string; generation: number }) => !this.disposed
      && (!requested || (selection?.id === requested.id && selection.generation === requested.generation))
      && !!workspace && !!primary
      && this.projects.get(projectId) === project
      && project?.workspaces.get(workspaceId) === workspace && workspace.root === workspaceRoot
      && this.activeProjectId === projectId
      && project?.activationGeneration === activationGeneration
      && this.projectActivationGeneration === activationGeneration
      && this.projectSelectionAction === selectionAction
      && (!rendererTarget || isPtyRendererSendTargetCurrent(this.captureRendererSendTarget(), rendererTarget))
      && (!selection || (!!terminal && this.selectedTerminal() === terminal
        && terminal.generation === selection.generation && this.workspaceOfTerminal(terminal) === workspace));
    if (!current() || !project || !primary) return Promise.resolve(null);
    const promise = (async () => {
      const needsLogin = await this.agentNeedsLogin();
      // Choose after auth I/O, so resolved permissions and closed actors cannot win entry.
      if (!current()) return null;
      if (!selection) {
        terminal = this.projectNavigationTerminal(project, intent, workspaceId);
        workspace = terminal ? this.workspaceOfTerminal(terminal)! : workspace;
        workspaceId = workspace!.id;
        workspaceRoot = workspace!.root;
        cwd = workspace!.primary ? project.cwd : workspace!.root;
      }
      const admitted = terminal ? { id: terminal.id, generation: terminal.generation } : null;
      const folder: FolderOpenedPayload = { cwd, projectId, workspaceId, activationGeneration, needsLogin,
        terminal: admitted, projectRoot: project.cwd, primaryWorkspaceId: primary.id };
      this.send("folder:opened", folder, rendererTarget);
      if (admitted) {
        project.lastTerminal = admitted;
        if (rendererTarget) this.terminalSelection = { ...admitted, target: rendererTarget };
        selection = admitted;
      } else this.terminalSelection = null;
      const activation = this.workspaceActivation;
      if (activation?.activationGeneration === activationGeneration) activation.workspaceId = workspaceId;
      return folder;
    })();
    this.workspaceActivation = { projectId, workspaceId, activationGeneration, selectionAction, target: rendererTarget, current, promise };
    return promise;
  }

  /**
   * True when the agent has no provider in core auth.json or in the process environment.
   * The check is boolean only. It never sends credentials to the renderer.
   */
  private async agentNeedsLogin(): Promise<boolean> {
    if (envHasAgentProvider(process.env)) return false;
    const authPath = join(homedir(), ".termina", "agent", "auth.json");
    try {
      const info = await stat(authPath);
      if (!info.isFile() || info.size === 0) {
        this.loginHint = null;
        return true;
      }
      if (info.size > MAX_AUTH_JSON_BYTES) {
        this.loginHint = { mtimeMs: info.mtimeMs, size: info.size, needsLogin: false };
        return false;
      }
      if (this.loginHint && this.loginHint.mtimeMs === info.mtimeMs && this.loginHint.size === info.size) {
        return this.loginHint.needsLogin;
      }
      const needsLogin = !authJsonHasCoreCredential(JSON.parse(await readFile(authPath, "utf8")));
      this.loginHint = { mtimeMs: info.mtimeMs, size: info.size, needsLogin };
      return needsLogin;
    } catch {
      this.loginHint = null;
      return true;
    }
  }

  /** After `/login` writes auth.json, drop the chrome hint without re-opening the folder. */
  private startLoginHintWatch(): void {
    const agentDir = join(homedir(), ".termina", "agent");
    try {
      mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    } catch {
      return;
    }
    try {
      this.loginHintWatcher?.close();
      this.loginHintWatcher = watch(agentDir, { persistent: false }, (_event, filename) => {
        const name = filename ?? "";
        if (name && name !== "auth.json") return;
        this.loginHint = null;
        if (this.loginHintTimer) clearTimeout(this.loginHintTimer);
        this.loginHintTimer = setTimeout(() => {
          this.loginHintTimer = null;
          void this.publishLoginHint();
        }, 50);
      });
    } catch {
      this.loginHintWatcher = null;
    }
  }

  private async publishLoginHint(): Promise<void> {
    if (this.disposed) return;
    const needsLogin = await this.agentNeedsLogin();
    if (this.disposed) return;
    this.send("auth:login-hint", { needsLogin });
  }

  /** Coalesce one project's close confirmation and teardown transaction. */
  private closeProject(projectId: string): Promise<{ ok: boolean; error?: string; cancelled?: boolean }> {
    const pending = this.projectClosePromises.get(projectId);
    if (pending) return pending;
    const promise = this.closeProjectOnce(projectId);
    this.projectClosePromises.set(projectId, promise);
    void promise.then(
      () => {
        if (this.projectClosePromises.get(projectId) === promise) this.projectClosePromises.delete(projectId);
      },
      () => {
        if (this.projectClosePromises.get(projectId) === promise) this.projectClosePromises.delete(projectId);
      },
    );
    return promise;
  }

  // Keep: project close owns lease/snapshot teardown and stays on TerminaApp.
  /** Tear down one project: manager, terminals, watchers, and store. */
  private async closeProjectOnce(projectId: string): Promise<{ ok: boolean; error?: string; cancelled?: boolean }> {
    const project = this.projects.get(projectId);
    if (!project) return { ok: false, error: "project not found" };
    const rendererTarget = this.captureRendererSendTarget();
    // An opening project is not teardown-safe yet. Let that request finish so
    // close cannot delete a partially initialized project that its opener is
    // still mutating.
    if (this.projectIsSwitching(projectId)) return { ok: false, error: "project is still opening" };
    const wasActiveAtStart = this.activeProjectId === projectId;
    const closeSelectionAction = wasActiveAtStart ? this.beginProjectSelectionAction() : this.projectSelectionAction;
    const closeActivationGeneration = wasActiveAtStart
      ? this.nextProjectActivationGeneration()
      : this.projectActivationGeneration;
    const restoreActive = async (): Promise<void> => {
      if (!wasActiveAtStart || this.projects.get(projectId) !== project || this.activeProjectId !== projectId) return;
      if (this.projectSelectionAction !== closeSelectionAction || this.projectActivationGeneration !== closeActivationGeneration) return;
      project.activationGeneration = closeActivationGeneration;
      await this.sendFolderOpened(
        project.cwd,
        project.id,
        this.primaryWorkspace(project)?.id ?? "",
        closeActivationGeneration,
        closeSelectionAction,
        rendererTarget,
      );
    };
    if (!(await this.confirmClose(projectId))) {
      await restoreActive();
      return { ok: false, cancelled: true };
    }
    this.switchingProjects.add(projectId);
    // Capture the project's ids before teardown removes candidate workspaces
    // and exited terminals leave the sets.
    const closingWorkspaceIds = new Set(project.workspaces.keys());
    const closingIds = [...project.terminalIds];
    // Snapshot identity before the awaits below. Roster restore can reuse a
    // free term-N; a late unfenced stop/close/drain would hit the new session.
    const closingTerminals = closingIds.map((id) => ({
      id,
      sidecarGeneration: this.runtime.sidecarWatchGeneration(id),
      inst: this.runtime.get(id) ?? null,
    }));
    const closeLeaseRequester = `close:${projectId}`;
    let closeLeaseWorkspaceId: string | null = null;
    try {
      await this.drainVerifyJobs(closingIds);
      await this.drainSidecarQueues(closingIds);
      await project.mineCommit.catch(() => undefined);
      // Confirmed close stops writers before waiting for their action leases.
      for (const { id, inst } of closingTerminals) {
        if (!inst || this.runtime.get(id) !== inst) continue;
        this.subagents.killOwner(id, "project closed");
        this.closeTerminal(id);
      }
      const primary = this.primaryWorkspace(project);
      if (primary) {
        const lease = await this.acquireWriteLease(primary.id, closeLeaseRequester, 8000);
        if (!lease.ok) {
          await restoreActive();
          return { ok: false, error: lease.error ?? "the project workspace is busy" };
        }
        closeLeaseWorkspaceId = primary.id;
      }
      await project.worldlines?.drainEvidence();
      await this.discardEditorDrafts(this.pendingDraftDiscards.get(projectId) ?? [], projectId);
      this.editorDraftSession.forgetProject(projectId);
      this.pendingDraftDiscards.delete(projectId);
      await project.worldlines?.dispose().catch(() => undefined);
      const retainSnapshots = project.worldlines?.retainsSnapshotStore() ?? false;
      project.worldlines = null;
      await this.clearMineFiles(project);
      // Drain only this project's terminals. Other open projects keep running.
      // Skip a term-N that roster restore reused while dispose was in flight.
      // A free slot is not "ours" across an await — release already dropped
      // its queue, and restore can adopt the id before the next statement.
      const closingInstanceOurs = (id: string, inst: AgentTerminalInstance | null): boolean =>
        inst !== null && this.runtime.get(id) === inst;
      const idsStillClosing = (): string[] =>
        closingTerminals.filter(({ id, inst }) => closingInstanceOurs(id, inst)).map(({ id }) => id);
      for (const { id, sidecarGeneration } of closingTerminals) {
        if (sidecarGeneration !== undefined) this.runtime.stopSidecar(id, sidecarGeneration);
      }
      await this.drainTerminals(closingIds, 2000, new Map(closingTerminals.map(({ id, inst }) => [id, inst])));
      await this.drainSidecarQueues(idsStillClosing());
      this.clearSidecarQueues(idsStillClosing());
      for (const ws of project.workspaces.values()) ws.watcher?.stop();
      for (const wsId of project.workspaces.keys()) this.workspaceOwners.delete(wsId);
      project.workspaces.clear();
      project.terminalIds.clear();
      // Scope every remaining cleanup to this project. Other open projects
      // keep their user edits, dispatch workers, and watch dedupe state.
      for (const wsId of closingWorkspaceIds) this.userEditsByWorkspace.delete(wsId);
      for (const [key, change] of this.lastWatchChange) {
        if (closingWorkspaceIds.has(change.workspaceId)) this.lastWatchChange.delete(key);
      }
      for (const { id, inst } of closingTerminals) {
        if (!closingInstanceOurs(id, inst) && this.runtime.has(id)) continue;
        this.busyAgents.delete(id);
        this.dispatchWorkers.delete(id);
        this.dispatchRuns.delete(id);
        this.clearMailbox(id);
      }
      await this.teardownRecording(
        project,
        closingWorkspaceIds,
        closingTerminals
          .filter(({ id, inst }) => closingInstanceOurs(id, inst) || !this.runtime.has(id))
          .map(({ id }) => id),
        retainSnapshots,
      );
      const projectIds = [...this.projects.keys()];
      const closingIndex = projectIds.indexOf(projectId);
      // Every failure path above has returned; the project is going away, so
      // its native preview views and isolated sessions close with it.
      this.webPreview?.closeProject(projectId);
      this.projects.delete(projectId);
      let nextSelectionAction = closeSelectionAction;
      let nextActivationGeneration = closeActivationGeneration;
      if (this.activeProjectId === projectId) {
        const remaining = [...this.projects.keys()];
        const next = closingIndex > 0 ? (remaining[closingIndex - 1] ?? remaining[0]) : remaining[0];
        // If another selection happened while teardown was in flight, the
        // target project may have become active after close was requested.
        // Its removal still needs a fresh recovery epoch, and the old send
        // must remain fenced.
        if (
          !wasActiveAtStart
          || this.projectSelectionAction !== closeSelectionAction
          || this.projectActivationGeneration !== closeActivationGeneration
        ) {
          nextSelectionAction = this.beginProjectSelectionAction();
          nextActivationGeneration = this.nextProjectActivationGeneration();
        }
        this.activeProjectId = next ?? null;
        if (next) {
          const nextProject = this.projects.get(next)!;
          nextProject.activationGeneration = nextActivationGeneration;
        }
      }
      // Persist after the replacement is fronted: the stored focus must be
      // the tab the user actually sees, not the project being torn down.
      this.persistOpenProjects();
      // The close event advances the renderer's stale-event watermark even
      // when no replacement project exists. It is emitted before the next
      // folder push to preserve the existing teardown ordering.
      this.send("project:closed", { projectId, activationGeneration: nextActivationGeneration }, rendererTarget);
      if (this.activeProjectId) {
        const nextProject = this.projects.get(this.activeProjectId);
        if (nextProject) {
          await this.sendFolderOpened(
            nextProject.cwd,
            nextProject.id,
            this.primaryWorkspace(nextProject)?.id ?? "",
            nextActivationGeneration,
            nextSelectionAction,
            rendererTarget,
          );
        }
      }
      return { ok: true };
    } finally {
      if (closeLeaseWorkspaceId) this.releaseWriteLease(closeLeaseWorkspaceId, closeLeaseRequester);
      this.switchingProjects.delete(projectId);
    }
  }

  /**
   * Tear down the snapshot store and worker of the previous project.
   * Retained user areas keep the native store that owns their merge lineage.
   */
  private async teardownRecording(project: ProjectState, closingWorkspaceIds: Set<string>, closingTerminalIds: Iterable<string>, retainSnapshots: boolean): Promise<void> {
    for (const [token, pending] of [...this.pendingPreflights]) {
      if (!closingWorkspaceIds.has(pending.workspaceId)) continue;
      clearTimeout(pending.timer);
      this.releaseWriteLease(pending.workspaceId, pending.leaseRequester);
      this.pendingPreflights.delete(token);
    }
    for (const [requestId, waiter] of [...this.flushWaiters]) {
      if (!closingWorkspaceIds.has(waiter.workspaceId)) continue;
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, failed: ["recording teardown"] });
      this.flushWaiters.delete(requestId);
    }
    await this.drainRecordingTasks();
    const promise = project.storePromise;
    project.storePromise = null;
    let store: SnapshotStore | null = null;
    try {
      store = promise ? await promise : null;
    } catch (err) {
      console.warn(`[main] snapshot store initialization failed during cleanup: ${String(err)}`);
    }
    const storeDir = project.storeDir;
    project.storeDir = null;
    if (store && storeDir && !retainSnapshots) {
      try {
        await store.destroy();
      } catch (err) {
        console.warn(`[main] snapshot store removal failed: ${String(err)}`);
      }
    }
    const ackPrefixes = [...closingTerminalIds].map((id) => `ack-${id}-`);
    try {
      const root = this.eventsDirBinding;
      if (root) {
        const entries = await boundPromotionListEntries({ root: this.eventsDir, rootIdentity: root });
        for (const entry of entries) {
          const f = entry.name;
          if (!ackPrefixes.some((prefix) => f.startsWith(prefix))) continue;
          // The primary root is still owned by this app. Candidate roots are
          // cleaned by their worldline binding before its manager is released.
          if (entry.kind === "file" || entry.kind === "symlink") {
            await this.removeBoundEventLeaf(this.eventsDir, root, f, entry.identity);
          }
        }
      }
    } catch {
      /* The events directory can be absent. */
    }
  }

  /** Wait until the given killed terminals have exited. A terminal that
   *  survives the deadline receives SIGKILL. Pass null to drain every
   *  terminal (app quit). When `owned` is set, a recycled term-N whose
   *  live instance is not the snapshotted one is left alone. */
  private async drainTerminals(
    ids: Iterable<string> | null,
    timeoutMs = 2000,
    owned?: ReadonlyMap<string, AgentTerminalInstance | null>,
  ): Promise<void> {
    const target = ids === null ? null : new Set(ids);
    const matches = (inst: AgentTerminalInstance): boolean => {
      if (target === null) return true;
      if (!target.has(inst.id)) return false;
      return !owned || owned.get(inst.id) === inst;
    };
    const anyAlive = (): boolean => {
      for (const inst of this.runtime.values()) {
        if (matches(inst)) return true;
      }
      for (const inst of this.runtime.nativeValues()) {
        if (matches(inst)) return true;
      }
      return false;
    };
    const deadline = Date.now() + timeoutMs;
    while (anyAlive() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const remaining = new Set([...this.runtime.values(), ...this.runtime.nativeValues()]);
    for (const inst of remaining) {
      if (matches(inst)) {
        inst.pty.killGroup("SIGKILL");
        inst.pty.kill("SIGKILL");
      }
    }
    // Logical forced cleanup is not node-pty completion. Keep the JS
    // environment and core alive until native callbacks and exit hooks finish.
    // A forced exit releases the logical terminal and still leaves this watch:
    // the native callback fences a recycled term-N. Dropping it here would
    // let that callback land on the replacement.
    while (anyAlive()) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  // -------------------------------------------------------------- watcher ---

  /** Start the watcher of one workspace. Returns the watcher. */
  private startWatcher(ws: WorkspaceState): ProjectWatcher {
    const watcher = new ProjectWatcher(ws.root, (p) => this.canonicalPath(p));
    // The workspace root is stable for the lifetime of this watcher. Keep its
    // canonical form in flight once so each filesystem event only resolves the
    // changed path.
    const canonicalRootPromise = this.canonicalPath(ws.root);
    const workspaceTerminals = (): AgentTerminalInstance[] =>
      [...ws.terminalIds].map((id) => this.runtime.get(id)).filter((t): t is AgentTerminalInstance => t !== undefined);
    watcher.onSourceChanged = () => this.invalidateWorkspaceVerify(ws, "Workspace activity after the recorded test run");
    watcher.onObservationLost = () => this.invalidateWorkspaceVerify(ws, "Source observation is unavailable");
    watcher.onChange = async (change) => {
      const rendererTarget = this.captureRendererSendTarget();
      const owner = this.projectOfWorkspace(ws.id);
      if (this.disposed || !owner || this.projectIsSwitching(owner.id)) return;
      const path = await this.canonicalPath(change.path);
      const canonicalRoot = await canonicalRootPromise;
      const relPath = relative(canonicalRoot, path);
      if (!relPath || relPath.startsWith("..") || isAbsolute(relPath)) return;
      // Keep the Quick Open inventory current. Only creates and modifications
      // arrive here; deletions come through onFileDeleted below. A watcher
      // overflow replays every observed path through these same callbacks, so
      // the index re-syncs rather than drifting. The root scopes the patch to
      // the indexed project; background workspaces never touch it.
      this.pathIndex.noteAdded(canonicalRoot, relPath);
      this.markCandidateEvidenceStale(ws.comparisonId);
      const now = Date.now();
      // Merge duplicate file system events for the same physical write
      // (same content, recent). A duplicate that lands after the run
      // settled must not appear as a fresh user edit.
      const watchIdentity = watchContentIdentity(change.content);
      // macOS can deliver a duplicate fs event seconds late (under load). The
      // window must outlive that delay, or the duplicate re-records an edit
      // the run already consumed. Identity is the full payload so a
      // suffix-only edit is not treated as the same write.
      // Reopened candidates can retain a prior workspace observing the same
      // tree. Each live workspace must receive its own source notification.
      const watchKey = JSON.stringify([ws.id, path]);
      const lastWatch = this.lastWatchChange.get(watchKey);
      const isDupWatch = lastWatch !== undefined && lastWatch.identity === watchIdentity && now - lastWatch.at < 5000;
      this.lastWatchChange.set(watchKey, { workspaceId: ws.id, identity: watchIdentity, at: now });
      evictOldest(this.lastWatchChange, TerminaApp.LAST_WATCH_MAX);
      if (isDupWatch) return;
      // The generation moves only on a real tree change. A duplicate event
      // (same bytes within the merge window) must not trip the preflight or
      // promotion generation fences.
      ws.generation++;
      // Keep per-turn project snapshots near live state without a walk per
      // event: one debounced refresh per burst.
      this.scheduleProjectSnapshot(ws.id);
      // A change with no busy agent terminal belongs to the user — unless a
      // verify run is running in this workspace: test outputs (snapshots,
      // coverage, fixtures) are automated writes, not user edits. The agent
      // receives user edits on its next turn (see the edits-<id>.md context
      // file).
      const busy = workspaceTerminals().filter((t) => t.busy);
      const verifyInWorkspace = [...this.verifyRuns.values()].some((inst) => inst.workspaceId === ws.id);
      if (busy.length === 0 && !verifyInWorkspace && !this.promotionPaths?.has(relPath)) {
        this.recordUserEdit(ws, { path, relPath, status: change.status, prev: change.prev, content: change.content, at: now });
      }
      // The watcher change event is the baseline authority for writes: it
      // carries the pre-change content, captured atomically before the cache
      // update. This is correct no matter which poll (sidecar vs watcher)
      // processed first — the tool event itself never sets write baselines.
      // A modified file without prev (first touch) stays UNDEFINED: reverting
      // refuses instead of deleting a file that existed pre-run.
      for (const inst of busy) {
        if (inst.baselines.has(path)) continue;
        if (change.status === "created") {
          this.setBaseline(inst, path, null);
        } else if (change.prev !== undefined) {
          this.setBaseline(inst, path, change.prev);
        } else {
          this.trackRecordingTask(this.fillBaseline(inst, path, change.status));
        }
      }
      // Attribute the change: the terminal whose recent tool event touched
      // this path owns it (attach the authoritative disk content to its tool
      // point — no extra dot). If nobody claims it (bash-driven or external),
      // broadcast a change point to every busy terminal.
      const owners: AgentTerminalInstance[] = [];
      const unowned: AgentTerminalInstance[] = [];
      for (const inst of busy) {
        const at = inst.lastToolAt.get(path);
        const mine = at !== undefined && now - at < TOOL_CHANGE_DEDUP_MS;
        (mine ? owners : unowned).push(inst);
      }
      if (owners.length > 0) {
        for (const inst of owners) {
          await this.recordModified(inst, path, change.status, true);
          // Fork Any Moment: the path joins the terminal's next capture.
          this.addPendingHint(inst, relPath);
          this.scheduleMomentCapture(inst, rendererTarget);
          const last = inst.timeline.at(-1);
          if (last && last.t === "tool" && last.path === path && this.contentSizeOk(change.content)) {
            last.content = change.content;
            this.setRunSnapshot(inst, path, change.content);
            this.resolveTimelineContentFill(last);
          }
        }
      } else if (!verifyInWorkspace) {
        for (const inst of unowned) {
          await this.recordModified(inst, path, change.status, true);
          this.addPendingHint(inst, relPath);
          this.scheduleMomentCapture(inst, rendererTarget);
          // An unowned change during a run is manual provenance: it marks
          // the run collaborative (WORLDLINES §6.5).
          if (inst.currentRun) inst.currentRun.unownedEdits++;
          const content = this.contentSizeOk(change.content) ? change.content : undefined;
          // Bash-driven changes provide the authoritative content for edit math.
          if (content !== undefined) this.setRunSnapshot(inst, path, content);
          // Burst coalescing: a build or install writing many files is one
          // moment. Refresh the last change dot instead of spraying dots.
          const last = inst.timeline.at(-1);
          if (last && last.t === "change" && now - (last.ts ?? 0) < CHANGE_BURST_MS) {
            last.path = path;
            last.relPath = relPath;
            last.status = change.status;
            if (content !== undefined) last.content = content;
            last.ts = now;
            const { content: _burstContent, ...pub } = last;
            this.send("timeline:event", { terminalId: inst.id, event: pub }, rendererTarget);
          } else {
            this.pushTimeline(inst, { t: "change", path, relPath, content, status: change.status }, rendererTarget);
          }
        }
      }
      // Keep the IPC light: push the content only when it fits the live
      // sync budget. The renderer fetches larger files on demand.
      const liveContent = Buffer.byteLength(change.content, "utf8") <= MAX_LIVE_SYNC_BYTES ? change.content : undefined;
      // The pre-change cache gives the exact transition. Cache the lines so
      // a later open paints the same highlight without tab history. The diff
      // runs in the session worker (issue #60): identical output, main stays
      // free for PTY/sidecar/IPC while the worker computes.
      let changedLines: number[] | undefined;
      if (change.prev !== undefined) {
        changedLines = await this.computeChangedLines(change.prev, change.content);
        this.setBounded(ws.changeLines, path, changedLines, TerminaApp.MAX_MODIFIED_FILES);
      } else {
        ws.changeLines.delete(path);
      }
      this.send("file:changed", { projectId: owner.id, workspaceId: ws.id, path, relPath, content: liveContent, status: change.status, changedLines }, rendererTarget);
    };
    watcher.onFileTouched = async (path, status) => {
      const owner = this.projectOfWorkspace(ws.id);
      if (this.disposed || !owner || this.projectIsSwitching(owner.id)) return;
      const canonical = await this.canonicalPath(path);
      const relPath = relative(await this.canonicalPath(ws.root), canonical);
      if (!relPath || relPath.startsWith("..") || isAbsolute(relPath)) return;
      // No generation bump here: every emit runs onChange first, which owns
      // the single bump per real change. A second bump would trip the
      // preflight/promotion fences on a touch-only event.
      this.markCandidateEvidenceStale(ws.comparisonId);
      for (const inst of workspaceTerminals()) {
        if (inst.busy) await this.recordModified(inst, canonical, status, true);
      }
    };
    watcher.onFileUncached = async (path, status) => {
      const rendererTarget = this.captureRendererSendTarget();
      const owner = this.projectOfWorkspace(ws.id);
      if (this.disposed || !owner || this.projectIsSwitching(owner.id)) return;
      const canonical = await this.canonicalPath(path);
      const canonicalRoot = await canonicalRootPromise;
      const relPath = relative(canonicalRoot, canonical);
      if (!relPath || relPath.startsWith("..") || isAbsolute(relPath)) return;
      // Oversized and binary files never reach onChange (no cached content),
      // but they still move the tree: hint the path so the next incremental
      // captures the bytes from disk.
      this.pathIndex.noteAdded(canonicalRoot, relPath);
      ws.generation++;
      this.markCandidateEvidenceStale(ws.comparisonId);
      this.scheduleProjectSnapshot(ws.id);
      for (const inst of workspaceTerminals()) {
        if (!inst.busy) continue;
        await this.recordModified(inst, canonical, status, true);
        if (!inst.currentRun) continue;
        this.addPendingHint(inst, relPath);
        this.scheduleMomentCapture(inst, rendererTarget);
      }
      ws.changeLines.delete(canonical);
      // Media previews and already-open text tabs still need to observe the
      // change. Fetch on demand; never push decoded binary bytes through IPC.
      this.send("file:changed", { projectId: owner.id, workspaceId: ws.id, path: canonical, relPath, status }, rendererTarget);
    };
    watcher.onFileDeleted = async (path) => {
      const rendererTarget = this.captureRendererSendTarget();
      const owner = this.projectOfWorkspace(ws.id);
      if (this.disposed || !owner || this.projectIsSwitching(owner.id)) return;
      const p = await this.canonicalPath(path);
      const canonicalRoot = await this.canonicalPath(ws.root);
      const relPath = relative(canonicalRoot, p);
      if (!relPath || relPath.startsWith("..") || isAbsolute(relPath)) return;
      this.pathIndex.noteRemoved(canonicalRoot, relPath);
      ws.generation++;
      this.scheduleProjectSnapshot(ws.id);
      this.markCandidateEvidenceStale(ws.comparisonId);
      this.send("file:deleted", { projectId: owner.id, workspaceId: ws.id, path: p }, rendererTarget);
      for (const inst of workspaceTerminals()) {
        await this.recordDeleted(inst, p, rendererTarget);
        // A delete moves the tree like any write: hint the path so the next
        // incremental drops it even though the watcher cache no longer
        // carries it.
        if (inst.busy && inst.currentRun) {
          this.addPendingHint(inst, relPath);
          this.scheduleMomentCapture(inst, rendererTarget);
        }
      }
      // A user-side deletion makes the recorded edit moot: drop the entry so
      // the context never points at a file that no longer exists. An empty
      // map must remove the file itself — the writer skips empty maps.
      const busy = workspaceTerminals().some((t) => t.busy);
      const edits = this.userEditsOf(ws);
      if (!busy && edits.delete(p)) {
        if (edits.size === 0) this.removeUserEditsFiles(ws);
        else this.scheduleUserEditsWrite();
      }
    };
    watcher.start();
    return watcher;
  }

  // ---------------------------------------------------------------- paths ---

  private async canonicalPath(p: string): Promise<string> {
    let tail = "";
    let cur = p;
    while (true) {
      try {
        const real = await fsRealpath(cur);
        return tail ? join(real, tail) : real;
      } catch {
        const parent = dirname(cur);
        if (parent === cur) return p;
        tail = tail ? join(basename(cur), tail) : basename(cur);
        cur = parent;
      }
    }
  }

  private async withinRoot(absPath: string, root: string): Promise<boolean> {
    if (!root) return false;
    const rel = relative(await this.canonicalPath(root), await this.canonicalPath(absPath));
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  }

  private async rel(absPath: string, root: string): Promise<string> {
    const p = await this.canonicalPath(absPath);
    return relative(await this.canonicalPath(root), p);
  }

  private explorerWorkspace(owner: unknown): { project: ProjectState; workspace: WorkspaceState } | { error: string } {
    const target = this.projectWorkspace(owner);
    if (!target) return { error: "invalid project workspace" };
    if (this.projectIsSwitching(target.project.id)) return { error: "project is not open" };
    return target;
  }

  /** Renderer file writes are only permitted in the open primary workspace. */
  private writableProjectWorkspace(owner: unknown): { project: ProjectState; workspace: WorkspaceState } | { error: string } {
    const target = this.explorerWorkspace(owner);
    if ("error" in target) return target;
    if (!target.workspace.primary) return { error: "Candidate files are read-only. Use candidate controls to promote or export changes." };
    return target;
  }

  /** The project/workspace must still be owned and open before a write commits. */
  private explorerWorkspaceIsLive(projectId: string, project: ProjectState, workspace: WorkspaceState, requester: string): boolean {
    return !this.projectIsSwitching(projectId)
      && this.projects.get(projectId) === project
      && project.workspaces.get(workspace.id) === workspace
      && this.workspaceOwners.get(workspace.id) === projectId
      && workspace.writerId === requester;
  }

  /** Serialize one Explorer mutation with capture, close, and other writers. */
  private async mutateExplorer(
    owner: unknown,
    mutation: (workspace: WorkspaceState, live: () => boolean) => Promise<{ ok: boolean; error?: string; name?: string }>,
  ): Promise<{ ok: boolean; error?: string; name?: string }> {
    const target = this.writableProjectWorkspace(owner);
    if ("error" in target) return { ok: false, error: target.error };
    const requester = `explorer:${target.project.id}:${randomUUID()}`;
    const lease = await this.acquireWriteLease(target.workspace.id, requester, 5000);
    if (!lease.ok) return { ok: false, error: lease.error ?? "the project workspace is busy" };
    try {
      const live = () => this.explorerWorkspaceIsLive(target.project.id, target.project, target.workspace, requester);
      if (!live()) return { ok: false, error: "project is not open" };
      return await mutation(target.workspace, live);
    } finally {
      this.releaseWriteLease(target.workspace.id, requester);
    }
  }

  private async projectAbs(workspace: WorkspaceState, relPath: string): Promise<string> {
    const abs = isAbsolute(relPath) ? relPath : join(workspace.root, relPath);
    if (await this.hasDanglingSymlink(abs)) throw new Error(`path outside project: ${relPath}`);
    const [root, path] = await Promise.all([this.canonicalPath(workspace.root), this.canonicalPath(abs)]);
    const rel = relative(root, path);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`path outside project: ${relPath}`);
    }
    return path;
  }

  /**
   * The entry itself for delete, rename, and move: the parent resolves, the
   * leaf does not. Resolving a final symlink acted on its target instead, so
   * deleting a link removed the directory it pointed to.
   */
  private async projectEntryAbs(workspace: WorkspaceState, relPath: string): Promise<string> {
    const abs = isAbsolute(relPath) ? relPath : join(workspace.root, relPath);
    const name = basename(abs);
    if (await this.hasDanglingSymlink(dirname(abs))) throw new Error(`path outside project: ${relPath}`);
    const [root, parent] = await Promise.all([this.canonicalPath(workspace.root), this.canonicalPath(dirname(abs))]);
    const path = join(parent, name);
    const rel = relative(root, path);
    if (!name || !rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`path outside project: ${relPath}`);
    }
    return path;
  }

  /** Path under dirAbs that does not exist. Collisions use " copy" then " copy N". */
  private unusedCopyDest(dirAbs: string, name: string): string | null {
    const first = join(dirAbs, name);
    if (!existsSync(first)) return first;
    const ext = extname(name);
    const stem = name.slice(0, name.length - ext.length);
    for (let n = 2; n < 100; n++) {
      const candidate = n === 2 ? `${stem} copy${ext}` : `${stem} copy ${n}${ext}`;
      const dest = join(dirAbs, candidate);
      if (!existsSync(dest)) return dest;
    }
    return null;
  }

  /**
   * Create an empty file only when nothing exists at the path (O_EXCL).
   * Explorer New File must never truncate an existing destination.
   */
  private async createFileExclusive(abs: string): Promise<void> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(abs, "wx", 0o666);
    } catch (err) {
      if (isErrno(err, "EEXIST")) throw new Error("destination already exists");
      throw err;
    }
    await handle.close().catch(() => undefined);
  }

  private async listDir(owner: unknown, absPath: string): Promise<{ entries: ExplorerEntry[]; error?: string; truncated?: boolean }> {
    const target = this.explorerWorkspace(owner);
    if ("error" in target) return { entries: [], error: target.error };
    const root = target.workspace.root;
    const generation = target.workspace.generation;
    const current = () => this.projectWorkspace(owner)?.workspace === target.workspace
      && !this.projectIsSwitching(target.project.id)
      && target.workspace.root === root && target.workspace.generation === generation;
    try {
      if (await this.hasDanglingSymlink(absPath)) return { entries: [], error: "path outside the project workspace" };
      const [rootCanon, dir] = await Promise.all([
        this.canonicalPath(target.workspace.root),
        this.canonicalPath(absPath),
      ]);
      const dirRel = relative(rootCanon, dir);
      if (dirRel.startsWith("..") || isAbsolute(dirRel)) return { entries: [], error: "path outside the project workspace" };
      const dirents = await readdir(dir, { withFileTypes: true });
      const visible = dirents.filter((ent) => !IGNORED_SEGMENTS.has(ent.name) && !ent.name.startsWith("."));
      visible.sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        if (aDir !== bDir) return aDir - bDir;
        return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      });
      const entries: ExplorerEntry[] = [];
      let truncated = false;
      for (const ent of visible) {
        if (entries.length >= MAX_EXPLORER_ENTRIES) {
          truncated = true;
          break;
        }
        const full = join(dir, ent.name);
        let child = full;
        let isDir = ent.isDirectory();
        if (ent.isSymbolicLink()) {
          try {
            // A symlink is the only entry that can resolve anywhere but here:
            // `dir` is the output of canonicalPath, so a plain child is already
            // canonical and needs no realpath walk. Resolving the link once
            // yields both the path to report and, via stat, whether it is a
            // directory — the same value canonicalPath would have returned.
            child = await fsRealpath(full);
            const st = await stat(full);
            isDir = st.isDirectory();
          } catch {
            continue;
          }
        }
        const relPath = relative(rootCanon, child);
        if (!relPath || relPath.startsWith("..") || isAbsolute(relPath)) continue;
        entries.push({
          name: ent.name,
          path: child,
          relPath,
          type: isDir ? "dir" : "file",
        });
      }
      if (!current()) return { entries: [], error: "project workspace changed while listing" };
      return truncated ? { entries, truncated: true } : { entries };
    } catch (err) {
      return { entries: [], error: (err as Error).message };
    }
  }

  // ------------------------------------------------------------------ IPC ---

  /** Capture the exact outbound owner before an async callback yields. */
  private captureRendererSendTarget(): PtyRendererSendTarget | null {
    const win = this.win;
    if (!win) return null;
    try {
      if (win.isDestroyed() || win.webContents.isDestroyed()) return null;
      return {
        window: win,
        webContents: win.webContents,
        windowGeneration: this.rendererWindowGeneration,
        rendererGeneration: this.rendererGeneration,
        nonce: this.rendererDocumentNonce,
      };
    } catch {
      // BrowserWindow/WebContents teardown can race target capture. A
      // missing target is safer than handing an async callback a partial one.
      return null;
    }
  }

  /**
   * Push one generic state update only to the document that owns it. A caller
   * that crosses an await captures its target before yielding; a synchronous
   * send failure is contained and cannot escape a watcher/menu callback.
   */
  private send(channel: string, payload: unknown, expected?: PtyRendererSendTarget | null): boolean {
    // `undefined` means a synchronous caller wants the current document;
    // an explicit null is a captured teardown and must stay a no-op rather
    // than accidentally retargeting a replacement document.
    const target = expected === undefined ? this.captureRendererSendTarget() : expected;
    if (!target) return false;
    const current = this.captureRendererSendTarget();
    const sent = sendPtyRendererMessage(current, target, this.rendererReady, channel, payload);
    if (sent) return true;
    if (!current) {
      // A destroyed current WebContents may make target capture return null.
      // Fence only when the target is still the app's exact document; an
      // old callback must never mutate a replacement renderer's scheduler.
      try {
        if (
          this.win === target.window
          && this.rendererWindowGeneration === target.windowGeneration
          && this.rendererGeneration === target.rendererGeneration
        ) {
          this.rendererReady = false;
          this.runtime.detachViewer(target.windowGeneration, target.rendererGeneration);
        }
      } catch {
        /* Teardown already fenced the document. */
      }
      return false;
    }
    // A stale target or a renderer that is already fenced is a no-op. In
    // particular, this branch must not reload or otherwise touch replacement
    // document state.
    if (!isPtyRendererSendTargetCurrent(current, target) || !this.rendererReady) return false;

    // Keep the PTY replay gate aligned with a current-document failure. The
    // Lifecycle listeners own normal crash handling; this branch fences and
    // reloads the current PTY document when WebContents.send failed before
    // Chromium delivered its render-process-gone event. A stale target never
    // reaches this branch, so an old callback cannot reload a replacement.
    try {
      if (!target.window.isDestroyed() && !target.webContents.isDestroyed()) {
        this.rendererReady = false;
        this.runtime.detachViewer(target.windowGeneration, target.rendererGeneration);
        this.reloadPtyDocument(target.window as BrowserWindow, target.windowGeneration);
      }
    } catch {
      /* Teardown already fenced the document. */
    }
    return false;
  }

  /** Deliver one bounded PTY chunk (or sequenced/mode PTY payload) only to the current loaded renderer. */
  private sendPtyEvent(
    channel: "pty:data" | "pty:exit" | "pty:modes",
    windowGeneration: number,
    rendererGeneration: number,
    payload: unknown,
  ): boolean {
    const win = this.win;
    if (
      !win
      || !this.rendererReady
      || !this.isCurrentPtyDocument(win, windowGeneration, rendererGeneration)
    ) return false;
    try {
      if (win.isDestroyed() || win.webContents.isDestroyed()) return false;
      if (win.webContents.isCrashed()) {
        this.reloadPtyDocument(win, windowGeneration);
        return false;
      }
      win.webContents.send(channel, payload);
      return true;
    } catch {
      // render-process-gone/destroy can race the readiness check. Returning
      // false leaves the chunk queued; invalidate the exact current document
      // and let its replacement navigation mint the next frame/nonce pair.
      this.reloadPtyDocument(win, windowGeneration);
      return false;
    }
  }

  /**
   * Push the surviving DECSET 2004 state before replayed chunks. Late attach
   * otherwise misses `\x1b[?2004h` that egress already retired.
   */
  private sendPtyModes(
    id: string,
    terminalGeneration: number,
    windowGeneration: number,
    rendererGeneration: number,
  ): boolean {
    const inst = this.runtime.get(id);
    if (!inst || inst.generation !== terminalGeneration) return false;
    return this.sendPtyEvent("pty:modes", windowGeneration, rendererGeneration, {
      id,
      generation: terminalGeneration,
      windowGeneration,
      rendererGeneration,
      bracketedPasteMode: inst.bracketedPasteMode,
      modifierReporting: inst.modifierReporting,
      applicationCursor: inst.applicationCursor,
    });
  }

  /** The one preview manager for this window, created on first use. */
  private ensureWebPreview(): WebPreviewManager | null {
    if (this.webPreview) return this.webPreview;
    const win = this.win;
    if (!win || win.isDestroyed()) return null;
    this.webPreview = new WebPreviewManager({
      // BrowserWindow stays the app window; the preview only mounts a child
      // WebContentsView on its contentView.
      window: win as unknown as WebPreviewWindow,
      // Same dist-electron directory as preload.cjs, in dev and inside the
      // packaged ASAR.
      preloadPath: join(__dirname, "web-preview-preload.cjs"),
      deps: {
        sessionForPartition: (partition) => session.fromPartition(partition) as unknown as WebPreviewSession,
        createView: ({ preload, session: part }) => new WebContentsView({
          webPreferences: {
            preload,
            session: part as unknown as Session,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
          },
        }) as unknown as WebPreviewView,
        // The manager only needs one-way listeners; every invoke stays on the
        // capability-gated registrar.
        ipcMain: {
          on: (channel, listener) => {
            electronIpcMain.on(channel, listener as unknown as Parameters<typeof electronIpcMain.on>[1]);
          },
          removeListener: (channel, listener) => {
            electronIpcMain.removeListener(channel, listener as unknown as Parameters<typeof electronIpcMain.removeListener>[1]);
          },
        },
        emitState: (state) => {
          this.send("preview:state", state);
        },
        emitPicked: (picked) => {
          this.send("preview:picked", picked);
        },
        getTerminalDeliveryTarget: (terminalId) => this.webPreviewTerminalTarget(terminalId),
        attachAgentImage: async (terminalId, png, mediaType) => {
          const inst = this.runtime.get(terminalId);
          if (!inst || inst.closed || inst.type !== "agent") return { ok: false, error: "terminal closed" };
          try {
            const attached = await appendPendingImages(
              this.eventsDirOf(inst),
              inst.id,
              [{ bytes: png, mediaType, id: randomUUID() }],
              { canCommit: () => this.runtime.get(terminalId) === inst },
            );
            return attached.ok ? { ok: true } : { ok: false, error: attached.error };
          } catch (error) {
            return { ok: false, error: (error as Error).message };
          }
        },
        writeTerminal: (terminalId, data) => this.writeTerminalInput(terminalId, data),
      },
    });
    return this.webPreview;
  }

  /** Drop native previews bound to a renderer document or window. */
  private disposeWebPreview(): void {
    const preview = this.webPreview;
    this.webPreview = null;
    void preview?.dispose().catch(() => undefined);
  }

  /** What main knows about a terminal that could receive visual context. */
  private webPreviewTerminalTarget(terminalId: string): WebPreviewTerminalTarget | null {
    const inst = this.runtime.get(terminalId);
    if (!inst || inst.closed || inst.pty.hasExited) return null;
    const activity = activityFor(this.activityInputs.get(terminalId) ?? emptyActivityInput());
    return {
      kind: inst.type === "agent" ? "agent" : inst.externalCli ? "external-cli" : "shell",
      busy: inst.busy,
      blocked: activity.state === "blocked",
      sessionFile: inst.type === "agent" ? inst.sessionFile : null,
      // appendPendingImages enforces the exact on-disk cap atomically; any
      // cached count here would only guess.
      pendingImageCount: 0,
    };
  }

  /** The one PTY-input path shared by terminals:write and preview delivery. */
  private writeTerminalInput(id: string, data: string) {
    const inst = this.runtime.get(id);
    if (!inst || inst.closed) return { ok: false, error: "terminal closed" };
    // Detect /clear (/new alias) slash command before it reaches the pty. The
    // bridge also catches it via the prompt payload, but /clear may reset the
    // session without a prompt/before_agent_start cycle.
    if (inst.type === "agent") this.trackNewCommandInput(id, data);
    // Keystrokes are tiny. Skip the UTF-8 scan until the payload is large.
    let text = data;
    if (data.length > 4096 && Buffer.byteLength(data, "utf8") > MAX_CLIPBOARD_BYTES) {
      text = capUtf8(data, MAX_CLIPBOARD_BYTES);
    }
    if (text === "\x03") {
      inst.interruptedAt = Date.now();
      inst.pty.interrupt();
    } else {
      inst.pty.write(text);
    }
    return { ok: true };
  }

  private readPreviewBounds(value: unknown): WebPreviewBounds | null {
    if (!isRecord(value)) return null;
    const { x, y, width, height, visible } = value;
    if (
      typeof x !== "number" || !Number.isFinite(x)
      || typeof y !== "number" || !Number.isFinite(y)
      || typeof width !== "number" || !Number.isFinite(width)
      || typeof height !== "number" || !Number.isFinite(height)
      || typeof visible !== "boolean"
    ) return null;
    return { x, y, width, height, visible };
  }

  private registerIpc(): void {
    // Keep: ipcMain.handle registration is the only IPC registrar.
    // Keep the existing registration surface, but make every invoke handler
    // pass through the one capability gate. `on` remains available only for
    // the PTY handshake messages, which apply the same gate explicitly below.
    const ipcMain = {
      handle: (channel: string, listener: (...args: any[]) => any) => this.handleIpc(channel, listener),
      on: electronIpcMain.on.bind(electronIpcMain),
    };
    electronIpcMain.on("renderer:capability", (event) => {
      event.returnValue = this.rendererCapabilityFor(event);
    });

    // ---- Project tabs ----
    ipcMain.handle("project:list", async () => {
      if (this.initialRestorePromise) await this.initialRestorePromise;
      const needsLogin = await this.agentNeedsLogin();
      return [...this.projects.values()].map((p) => ({
        id: p.id,
        cwd: p.cwd,
        workspaceId: this.primaryWorkspace(p)?.id ?? "",
        active: p.id === this.activeProjectId,
        terminals: p.terminalIds.size,
        needsLogin,
        activationGeneration: p.activationGeneration,
      }));
    });
    ipcMain.handle("work:overview", async () => {
      if (this.initialRestorePromise) await this.initialRestorePromise;
      return this.workOverview();
    });
    ipcMain.handle("work:inspect", async (_e, id: unknown) => {
      if (this.initialRestorePromise) await this.initialRestorePromise;
      return this.inspectWorkAttention(id);
    });
    ipcMain.handle("project:open", async () => {
      if (this.initialRestorePromise) await this.initialRestorePromise;
      return this.openFolder();
    });
    ipcMain.handle("project:open-path", async (_e, cwd: unknown) => {
      if (this.initialRestorePromise) await this.initialRestorePromise;
      if (app.isPackaged && process.env.TERMINA_E2E !== "1") return { cancelled: true };
      if (typeof cwd !== "string") return { cancelled: true };
      try {
        await access(cwd);
      } catch {
        return { cancelled: true };
      }
      return this.openProjectAt(cwd);
    });
    ipcMain.handle("project:activate", async (_e, projectId: unknown, intent: unknown): Promise<ProjectActivateResult> => {
      if (typeof projectId !== "string" || !this.projects.has(projectId)
        || (intent !== "entry" && intent !== "context")) return { ok: false };
      const folder = await this.activateProject(projectId, undefined, undefined, undefined, undefined, intent);
      return folder ? { ok: true, folder } : { ok: false };
    });
    ipcMain.handle("project:close", async (_e, projectId: unknown) => {
      if (typeof projectId !== "string") return { ok: false, error: "invalid project" };
      return this.closeProject(projectId);
    });
    ipcMain.handle("project:reorder", (_e, ids: unknown) => this.reorderProjects(ids));
    ipcMain.handle("project:branch", async (_e, projectId: unknown): Promise<string | null> => {
      if (this.initialRestorePromise) await this.initialRestorePromise;
      const targetId = typeof projectId === "string" ? projectId : this.activeProjectId;
      const project = targetId ? this.projects.get(targetId) : null;
      const ws = project ? (this.displayedWorkspace(project) ?? this.primaryWorkspace(project)) : null;
      if (!ws) return null;
      try {
        return await gitBranch(ws.root);
      } catch {
        return null;
      }
    });
    ipcMain.handle("terminals:reorder", (_e, projectId: unknown, ids: unknown) => this.reorderProjectTerminals(projectId, ids));

    ipcMain.handle("shell:open-external", async (_e, url: unknown) => {
      const href = typeof url === "string" ? terminalWebUrl(url) : null;
      if (!href) return { ok: false, error: "that link cannot be opened" };
      try {
        await shell.openExternal(href);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    });

    // ---- live web preview & visual inspector ----
    ipcMain.handle("preview:open", async (_e, owner: unknown, url: unknown) => {
      const target = this.projectWorkspace(owner);
      if (!target) return { ok: false, error: "Open a project first" };
      if (typeof url !== "string") return { ok: false, error: "Enter a localhost URL" };
      const preview = this.ensureWebPreview();
      if (!preview) return { ok: false, error: "Web Preview is unavailable" };
      return preview.open(target.project.id, url);
    });
    ipcMain.handle("preview:set-bounds", (_e, previewId: unknown, rawBounds: unknown) => {
      if (typeof previewId !== "string") return;
      const bounds = this.readPreviewBounds(rawBounds);
      if (!bounds) return;
      this.webPreview?.setBounds(previewId, bounds);
    });
    ipcMain.handle("preview:navigate", (_e, previewId: unknown, url: unknown) => {
      if (typeof previewId !== "string" || typeof url !== "string") {
        return { ok: false, error: "invalid preview target" };
      }
      return this.webPreview?.navigate(previewId, url) ?? { ok: false, error: "Preview is unavailable" };
    });
    ipcMain.handle("preview:reload", (_e, previewId: unknown) => {
      if (typeof previewId !== "string") return { ok: false, error: "invalid preview target" };
      return this.webPreview?.reload(previewId) ?? { ok: false, error: "Preview is unavailable" };
    });
    ipcMain.handle("preview:close", (_e, previewId: unknown) => {
      if (typeof previewId !== "string") return;
      this.webPreview?.close(previewId);
    });
    ipcMain.handle("preview:set-inspect", (_e, previewId: unknown, enabled: unknown) => {
      if (typeof previewId !== "string" || typeof enabled !== "boolean") {
        return { ok: false, error: "invalid preview target" };
      }
      return this.webPreview?.setInspect(previewId, enabled) ?? { ok: false, error: "Preview is unavailable" };
    });
    ipcMain.handle("preview:send-selection", async (_e, previewId: unknown, terminalId: unknown, note: unknown) => {
      if (typeof previewId !== "string" || typeof terminalId !== "string") {
        return { ok: false, attachedImage: false, error: "invalid preview target" };
      }
      if (note !== undefined && typeof note !== "string") {
        return { ok: false, attachedImage: false, error: "invalid note" };
      }
      const inst = this.runtime.get(terminalId);
      if (!inst || inst.closed) return { ok: false, attachedImage: false, error: "terminal closed" };
      return this.webPreview?.sendSelection(previewId, terminalId, note)
        ?? { ok: false, attachedImage: false, error: "Preview is unavailable" };
    });

    ipcMain.handle("clipboard:write", (_e, text: unknown) => {
      if (typeof text !== "string") return { ok: false, error: "clipboard text is invalid" };
      if (Buffer.byteLength(text, "utf8") > MAX_CLIPBOARD_BYTES) return { ok: false, error: "clipboard text is too large" };
      clipboard.writeText(text);
      return { ok: true };
    });
    ipcMain.handle("clipboard:read", () => capUtf8(clipboard.readText(), MAX_CLIPBOARD_BYTES));
    ipcMain.handle("clipboard:edit", (_e, command: unknown) => {
      if (!this.win || this.win.isDestroyed()) return;
      if (command === "copy") this.win.webContents.copy();
      else if (command === "cut") this.win.webContents.cut();
      else if (command === "paste") this.win.webContents.paste();
    });
    ipcMain.handle("terminals:paste", (_e, id: unknown) => this.pasteTerminal(id));
    ipcMain.handle("terminals:drop-files", (e, id: unknown, paths: unknown) => this.dropTerminalFiles(e, id, paths));
    ipcMain.handle("settings:get", () => {
      const next = normalizeAppPreferences(this.preferences);
      return { ...next, shortcuts: { ...next.shortcuts } };
    });
    ipcMain.handle("settings:update", (_e, update: unknown, activateShortcuts?: boolean) =>
      this.updatePreferences(update, activateShortcuts === true),
    );
    ipcMain.handle("settings:shortcuts", (_e, shortcuts: unknown) => this.setKeyboardShortcuts(shortcuts));
    ipcMain.handle("menu:terminal-focus", (_e, focused: unknown) => this.setCoreTerminalFocused(focused));
    ipcMain.handle("update:get", () => this.appUpdater?.getState() ?? { status: "disabled" as const, currentVersion: app.getVersion() });
    ipcMain.handle("update:check", async () => {
      return (await this.appUpdater?.check()) ?? { status: "disabled" as const, currentVersion: app.getVersion() };
    });
    ipcMain.handle("update:install", () => this.installAppUpdate());

    ipcMain.handle("terminals:create", async (_e, opts?: unknown) => {
      const parsed = parseTerminalCreateOptions(opts);
      if (!parsed.ok) return parsed;
      const { type, shell, engine, cli, fromTerminalId, projectId } = parsed.value;
      if (shell) {
        const shells = await detectShells();
        if (!shells.some((item) => item.path === shell)) return { ok: false, error: "unknown shell" };
      }
      try {
        // An explicit but unresolvable project id fails closed: silently
        // landing the terminal in the active project misattributes its
        // session, recordings, and worldlines.
        if (projectId && !this.projects.has(projectId)) return { ok: false, error: "unknown project" };
        // A New Terminal landing after closeProjectOnce snapshots its ids is
        // never closed and runs degraded: refuse creation into a switching
        // project. Restore/promotion/candidate creation bypass this IPC gate
        // internally and legitimately run while switching.
        const createTarget = (projectId ? this.projects.get(projectId) : undefined) ?? this.project();
        if (this.disposed || (createTarget && this.projectIsSwitching(createTarget.id))) {
          return { ok: false, error: "the project is changing" };
        }
        const t = await this.createUserTerminal({ type, shell, engine, cli, fromTerminalId, projectId });
        return { ok: true, id: t.id };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    });
    ipcMain.handle("terminals:shells", () => detectShells());
    // PTY delivery control is deliberately a single typed preload path. The
    // sender and capability checks fence delayed messages from a renderer that
    // has crashed or been replaced, while the terminal generation fences id reuse.
    ipcMain.on("pty:ready", (event, id: unknown, generation: unknown, capability: unknown) => {
      if (!this.isTrustedRenderer(event, capability)) return;
      if (typeof id !== "string" || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) return;
      const rendererCapability = parseRendererCapability(capability);
      const frameIdentity = this.readIpcFrameIdentity(event);
      const current = this.currentPtyLifecycle();
      // A ready message is a capability proof for one concrete document and
      // one concrete main frame. A stale process/frame pair cannot borrow the
      // new document's nonce through the same WebContents.
      if (
        this.rendererAwaitingNewFrame
        || !frameIdentity
        || !current
        || !rendererCapability
        || current.processId < 1
        || current.frameRoutingId < 1
        || !isPtyReadyHandshakeCurrent(
          current,
          current,
          rendererCapability.nonce,
          frameIdentity.processId,
          frameIdentity.frameRoutingId,
        )
      ) return;
      // The preload's nonce is issued by main for this exact document. It is
      // a stronger final proof than a frame-finish callback (which has no
      // document token), so a delayed failure/finish callback cannot strand a
      // valid replacement before hydration.
      if (this.rendererLoadPending || !this.rendererReady) {
        if (!this.runtime.attachViewer(this.rendererWindowGeneration, this.rendererGeneration)) return;
        this.rendererLoadPending = false;
        this.rendererPendingLoad = null;
        this.rendererReady = true;
      }
      // Restore DECSET 2004 before the first replayed quantum so xterm's
      // paste wrapper matches the child's mode. Pump is scheduled after this
      // send, so the renderer applies the CSI before writing PTY bytes.
      this.sendPtyModes(
        id,
        generation,
        this.rendererWindowGeneration,
        this.rendererGeneration,
      );
      this.runtime.attach(
        id,
        generation,
        this.rendererWindowGeneration,
        this.rendererGeneration,
      );
    });
    ipcMain.on("pty:ack", (event, payload: unknown, capability: unknown) => {
      if (!this.isTrustedRenderer(event, capability)) return;
      const p = parsePtyAckPayload(payload);
      if (!p) return;
      this.runtime.acknowledge(
        p.id,
        p.generation,
        p.windowGeneration,
        p.rendererGeneration,
        p.sequence,
      );
    });
    ipcMain.handle("terminals:select", (_event, id: unknown, generation: unknown) => this.selectTerminal(id, generation));
    ipcMain.handle("terminals:close", (_event, id: unknown, generation: unknown) => {
      const ref = parseTerminalTarget(id, generation);
      if (!ref) return { ok: false, error: "invalid terminal target" };
      return this.requestTerminalClose(ref.id, ref.generation);
    });
    ipcMain.handle("terminals:write", (_e, id: unknown, data: unknown) => {
      if (typeof id !== "string" || typeof data !== "string") return;
      this.writeTerminalInput(id, data);
    });
    ipcMain.handle("terminals:resize", (_e, id: unknown, cols: unknown, rows: unknown) => {
      if (typeof id !== "string" || !Number.isFinite(cols) || !Number.isFinite(rows)) return;
      const inst = this.runtime.get(id);
      if (!inst || inst.closed) return;
      // Floor at 2 (a 1-wide pty collapses layouts); clamp absurd sizes
      // before they reach the ioctl.
      const clampedCols = Math.min(MAX_TERMINAL_DIMENSION, Math.max(2, Math.floor(Number(cols))));
      const clampedRows = Math.min(MAX_TERMINAL_DIMENSION, Math.max(2, Math.floor(Number(rows))));
      inst.pty.resize(clampedCols, clampedRows);
    });
    ipcMain.handle("terminals:list", async () => {
      if (this.initialRestorePromise) await this.initialRestorePromise;
      this.sendInstances();
      return this.instanceList();
    });

    // Keep: worldline IPC stays on the one registrar; WorldlineManager owns comparisons.
    // ---- Worldlines: run records (WORLDLINES §6.5) ----
    ipcMain.handle("worldline:runs", (_e, terminalId?: string) => {
      if (terminalId) {
        return this.projectOfTerminal(terminalId)?.worldlines?.runSummaries(terminalId) ?? [];
      }
      return this.project()?.worldlines?.runSummaries() ?? [];
    });

    // ---- Worldlines: candidates (WORLDLINES §6.5, §6.6) ----
    ipcMain.handle("worldline:list", (_e, projectId: unknown) => {
      if (typeof projectId !== "string") return [];
      return this.projects.get(projectId)?.worldlines?.listWithEvidence() ?? [];
    });
    ipcMain.handle("worldline:promote", (_e, comparisonId: string, label: "A" | "B", force?: boolean) => {
      if (!isWorldlineLabel(label)) return { ok: false, error: "invalid candidate" };
      if (force !== undefined && force !== true && force !== false) return { ok: false, error: "invalid force" };
      const manager = this.projectOfComparison(comparisonId)?.worldlines;
      if (!manager) return Promise.resolve({ ok: false, error: "candidate not found" });
      return manager.promote(comparisonId, label, force === true);
    });
    ipcMain.handle("worldline:export", (_e, comparisonId: string, label: "A" | "B") => {
      if (!isWorldlineLabel(label)) return { ok: false, error: "invalid candidate" };
      const manager = this.projectOfComparison(comparisonId)?.worldlines;
      if (!manager) return Promise.resolve({ ok: false, error: "candidate not found" });
      return manager.exportCandidate(comparisonId, label);
    });
    ipcMain.handle("worldline:challenge", async (_e, runId: string, profile: unknown) => {
      if (!isChallengeProfile(profile)) return { ok: false, error: "invalid challenge profile" };
      const manager = this.projectForRun(runId)?.worldlines;
      if (!manager) return { ok: false, error: "run not found" };
      return manager.challenge(runId, profile);
    });
    ipcMain.handle("worldline:evidence", (_e, comparisonId: string) => {
      const manager = this.projectOfComparison(comparisonId)?.worldlines;
      if (!manager) return Promise.resolve({ ok: false, error: "comparison not found" });
      return manager.measureEvidence(comparisonId);
    });
    ipcMain.handle("worldline:fork-point", async (_e, terminalId: string, seq: number) => {
      const inst = this.runtime.get(terminalId);
      if (!inst) return { ok: false, error: "terminal not found" };
      const owner = this.projectOfTerminal(terminalId);
      if (!owner) return { ok: false, error: "no project open" };
      await this.initWorldlines(owner);
      const ev = inst.timeline.find((e) => e.seq === seq) ?? null;
      return owner.worldlines!.forkPoint(terminalId, ev);
    });
    const wlOf = (comparisonId: string) => this.projectOfComparison(comparisonId)?.worldlines ?? null;
    ipcMain.handle("worldline:details", (_e, comparisonId: string, label: "A" | "B") => {
      if (!isWorldlineLabel(label)) return { ok: false, error: "invalid candidate" };
      return wlOf(comparisonId)?.details(comparisonId, label) ?? { ok: false, error: "worldlines unavailable" };
    });
    ipcMain.handle("worldline:challenge-candidate", (_e, comparisonId: string, label: "A" | "B", profile: unknown) => {
      if (!isWorldlineLabel(label)) return { ok: false, error: "invalid candidate" };
      if (!isChallengeProfile(profile)) return { ok: false, error: "invalid challenge profile" };
      return wlOf(comparisonId)?.challengeFromCandidate(comparisonId, label, profile) ?? { ok: false, error: "worldlines unavailable" };
    });
    ipcMain.handle("worldline:file", (_e, comparisonId: string, label: "A" | "B", relPath: string) => {
      if (!isWorldlineLabel(label)) return { ok: false, error: "invalid candidate" };
      return wlOf(comparisonId)?.fileOf(comparisonId, label, relPath) ?? { ok: false, error: "worldlines unavailable" };
    });
    ipcMain.handle("worldline:base-file", (_e, comparisonId: string, relPath: string) => wlOf(comparisonId)?.baseFileOf(comparisonId, relPath) ?? { ok: false, error: "worldlines unavailable" });
    ipcMain.handle("worldline:fork-run", async (_e, runId: string) => {
      const manager = this.projectForRun(runId)?.worldlines;
      if (!manager) return { ok: false, error: "run not found" };
      return manager.forkRun(runId);
    });
    ipcMain.handle("worldline:cancel", (_e, comparisonId: string) => wlOf(comparisonId)?.cancel(comparisonId) ?? { ok: false, error: "worldlines unavailable" });
    ipcMain.handle("worldline:discard", (_e, comparisonId: string) => wlOf(comparisonId)?.discard(comparisonId) ?? { ok: false, error: "worldlines unavailable" });
    ipcMain.handle("worldline:open-terminal", async (_e, comparisonId: string, label: "A" | "B") => {
      if (!isWorldlineLabel(label)) return { ok: false, error: "invalid candidate" };
      const manager = wlOf(comparisonId);
      if (!manager) return { ok: false, error: "worldlines unavailable" };
      const result = await manager.openTerminal(comparisonId, label);
      if (result.ok && result.terminalId) {
        this.runtime.subscribe(result.terminalId, worldlineViewerId(comparisonId, label));
      }
      return result;
    });
    // ---- Editor flush (run-start preflight) ----
    const resolveWaiter = <T>(
      waiters: Map<string, { timer: ReturnType<typeof setTimeout>; resolve: (value: T) => void }>,
      guard: (value: unknown) => value is T,
      requestId: unknown,
      result: unknown,
    ): void => {
      if (typeof requestId !== "string" || !guard(result)) return;
      const waiter = waiters.get(requestId);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      waiters.delete(requestId);
      waiter.resolve(result);
    };
    ipcMain.handle("editor:flush-report", (_e, requestId: unknown, result: unknown) =>
      resolveWaiter(this.flushWaiters, isFlushResult, requestId, result));
    ipcMain.handle("editor:unsaved-report", (_e, requestId: unknown, result: unknown) =>
      resolveWaiter(this.unsavedWaiters, isUnsavedConfirmResult, requestId, result));
    /** The flush saves go through the lease holder (the preflight). */
    ipcMain.handle("file:flush-save", async (_e, absPath: string, content: string, writerId: string, owner: unknown, restore: unknown) => {
      if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_OPEN_FILE_SIZE) return { ok: false, error: "file content is too large" };
      // The TypeScript annotation is not runtime validation: null (or any
      // non-string/empty value) must never match an idle workspace's holder.
      if (typeof writerId !== "string" || writerId.length === 0) return { ok: false, error: "the flush does not hold the write lease" };
      const target = this.writableProjectWorkspace(owner);
      if ("error" in target) return { ok: false, error: target.error };
      const managed = await this.managedPath(absPath, target.workspace.id);
      if (!managed || managed.workspace.id !== target.workspace.id) return { ok: false, error: "path is outside the project workspace" };
      // Join the holder's lease across the write: a stale holder that
      // released after admission is rejected here, and a competing writer
      // cannot interleave while the depth is held.
      if (!this.joinWriteLease(managed.workspace.id, writerId)) return { ok: false, error: "the flush does not hold the write lease" };
      try {
        return await this.writeLeasedEditorFile(managed.path, content, restore === true);
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      } finally {
        this.releaseWriteLease(managed.workspace.id, writerId);
      }
    });

    // ---- Verify & Iterate ----
    ipcMain.handle("verify:detect", (_e, terminalId?: string) => {
      // A candidate terminal detects from its own isolated tree.
      if (terminalId !== undefined) {
        if (typeof terminalId !== "string") return null;
        const inst = this.runtime.get(terminalId);
        return inst ? detectTestCommand(inst.cwd) : null;
      }
      return detectTestCommand(this.terminalCwd());
    });
    ipcMain.handle("verify:run", (_e, terminalId: string) => this.runVerify(terminalId));
    ipcMain.handle("verify:cancel", (_e, terminalId: string) => this.cancelVerify(terminalId));
    ipcMain.handle("verify:report", (_e, id: unknown, generation: unknown) => this.verifyReport(id, generation));

    // ---- Mine ----
    ipcMain.handle("mine:set", (_e, path: string, mine: boolean, owner: unknown) => this.setMineFile(path, mine, owner));
    ipcMain.handle("mine:list", (_e, owner: unknown) => {
      const target = this.projectWorkspace(owner);
      if (!target || !target.workspace.primary) return [];
      return [...target.project.mineFiles];
    });

    // ---- Dispatch ----
    ipcMain.handle("dispatch:run", (_e, terminalId: string, taskText?: string, model?: string) =>
      this.dispatchRun(
        terminalId,
        typeof taskText === "string" ? taskText : undefined,
        typeof model === "string" ? model : undefined,
      ),
    );

    // ---- Session Search ----
    ipcMain.handle("session:search", (_e, query: unknown) => this.searchSessions(typeof query === "string" ? query : ""));
    ipcMain.handle("file:search", (_e, query: unknown, source: unknown) => this.searchProjectFiles(typeof query === "string" ? query : "", source));
    ipcMain.handle("file:record-recent", (_e, projectId: unknown, relPath: unknown) => this.rememberFile(projectId, relPath));
    ipcMain.handle("content:search", (_e, pattern: unknown, source: unknown) => this.searchProjectContent(pattern, source));

    // ---- Plan Board ----
    ipcMain.handle("plan:get", (_e, terminalId: string) => this.runtime.get(terminalId)?.plan ?? []);

    // ---- GitHub intake (issues & PRs) ----
    ipcMain.handle("github:fetch", async (_e, projectId: unknown, refOrUrl: unknown) => {
      if (typeof projectId !== "string" || typeof refOrUrl !== "string") {
        return { ok: false, error: "invalid GitHub intake request" };
      }
      const project = this.projects.get(projectId);
      if (!project || this.disposed || this.projectIsSwitching(project.id)) {
        return { ok: false, error: "the project is not available" };
      }
      return this.githubIntake.fetch(project.id, project.canonicalRoot, refOrUrl);
    });
    ipcMain.handle("github:send-to-terminal", async (_e, terminalId: unknown, bundleId: unknown, instruction: unknown) => {
      if (typeof bundleId !== "string" || (instruction !== undefined && typeof instruction !== "string")) {
        return { ok: false, error: "invalid GitHub intake request" };
      }
      const bundle = this.githubIntake.getBundle(bundleId);
      if (!bundle) return { ok: false, error: "the GitHub item expired; fetch it again" };
      const project = this.projects.get(bundle.projectId);
      if (!project || this.disposed || this.projectIsSwitching(project.id)) {
        return { ok: false, error: "the project is not available" };
      }
      let target = typeof terminalId === "string" && terminalId ? this.runtime.get(terminalId) : undefined;
      if (target && (target.closed || target.projectId !== project.id
        || (target.type !== "agent" && !target.externalCli))) {
        target = undefined;
      }
      if (!target) {
        target = [...this.runtime.values()].find((t) => !t.closed && t.type === "agent"
          && t.projectId === project.id && this.workspaceOfTerminal(t)?.primary === true);
      }
      if (!target) {
        try {
          target = await this.createUserTerminal({
            type: "agent",
            engine: "core",
            projectId: project.id,
            workspaceId: this.primaryWorkspace(project)?.id,
            persist: true,
          });
        } catch (err) {
          return { ok: false, error: (err as Error).message };
        }
      }
      if (target.type === "agent" && target.busy) {
        return { ok: false, error: "The target terminal is busy. Wait for it to finish, then send." };
      }
      const written = this.writeTerminalInput(target.id,
        `\x1b[200~${formatGithubTerminalContext(bundle, typeof instruction === "string" ? instruction : undefined)}\x1b[201~`);
      return written.ok
        ? { ok: true, terminalId: target.id }
        : { ok: false, error: written.error ?? "Could not write to terminal" };
    });
    ipcMain.handle("github:import-to-plan", async (_e, terminalId: unknown, bundleId: unknown, selectedIndices: unknown) => {
      if (typeof bundleId !== "string" || !Array.isArray(selectedIndices)
        || selectedIndices.some((value) => !Number.isSafeInteger(value) || (value as number) < 0)) {
        return { ok: false, error: "invalid GitHub intake request" };
      }
      const bundle = this.githubIntake.getBundle(bundleId);
      if (!bundle) return { ok: false, error: "the GitHub item expired; fetch it again" };
      const project = this.projects.get(bundle.projectId);
      if (!project || this.disposed || this.projectIsSwitching(project.id)) {
        return { ok: false, error: "the project is not available" };
      }
      const wanted = new Set(selectedIndices as number[]);
      const selected = bundle.items.filter((item) => wanted.has(item.index));
      if (selected.length === 0) return { ok: false, error: "select at least one extracted item" };
      const ownerError = (inst: AgentTerminalInstance): string | null =>
        planOwnerError(this.planOwnerFacts(inst, project, this.workspaceOfTerminal(inst) ?? null));
      const preferred = typeof terminalId === "string" ? this.runtime.get(terminalId) : undefined;
      const preferredOwner = preferred && !preferred.closed && preferred.projectId === project.id
        ? preferred
        : undefined;
      let owner: AgentTerminalInstance | undefined;
      if (preferredOwner) {
        const error = ownerError(preferredOwner);
        if (error === null) owner = preferredOwner;
        else if (this.planOwnerFacts(preferredOwner, project, this.workspaceOfTerminal(preferredOwner) ?? null).busy) {
          return { ok: false, error };
        }
      }
      owner ??= [...this.runtime.values()].find((t) => !t.closed && t.projectId === project.id
        && ownerError(t) === null);
      if (!owner) {
        const existing = [...this.runtime.values()].find((t) => !t.closed && t.projectId === project.id
          && t.type === "agent");
        if (existing) {
          return { ok: false, error: ownerError(existing) ?? "Choose a persistent primary agent Plan Board." };
        }
        try {
          owner = await this.createUserTerminal({
            type: "agent",
            engine: "core",
            projectId: project.id,
            workspaceId: this.primaryWorkspace(project)?.id,
            persist: true,
          });
        } catch (err) {
          return { ok: false, error: (err as Error).message };
        }
      }
      let imported = 0;
      const texts = new Set(owner.plan.map((task) => task.text));
      for (const item of selected) {
        if (owner.plan.length >= MAX_ROSTER_PLAN_TASKS) break;
        if (texts.has(item.text)) continue;
        texts.add(item.text);
        owner.plan.push({
          text: item.text,
          paths: [...item.paths],
          state: "pending",
          source: { kind: "github", ref: bundle.ref, url: bundle.url },
        });
        imported++;
      }
      this.savePlanRoster(owner);
      this.sendPlan(owner);
      return { ok: true, terminalId: owner.id, imported };
    });

    // ---- Session Timeline ----
    ipcMain.handle("timeline:get", (_e, terminalId: string) => {
      const tl = this.runtime.get(terminalId)?.timeline ?? [];
      return tl
        .filter((event) => !!event.stateId && !!event.entryId && !event.evicted)
        .map(({ content: _content, ...pub }) => pub);
    });
    ipcMain.handle("timeline:prefix", (_e, terminalId: string) => {
      const inst = this.runtime.get(terminalId);
      if (!inst) return { terminalId, ok: 0, error: 0, open: 0, activity: { state: "idle", reason: null, intervention: null } };
      return this.timelinePrefixOf(inst);
    });
    ipcMain.handle("timeline:progress", (_e, terminalId: string, seq: number) => this.timelineProgress(terminalId, seq));
    ipcMain.handle("timeline:restore-file", (_e, terminalId: unknown, generation: unknown, seq: unknown) => this.restoreTimelineFile(terminalId, generation, seq));
    ipcMain.handle("timeline:content", async (_e, terminalId: string, seq: number) => {
      const inst = this.runtime.get(terminalId);
      const ev = inst?.timeline.find((e) => e.seq === seq);
      if (!ev) return { ok: false, seq };
      if (ev.content === undefined) {
        const pending = this.timelineContentFills.get(ev);
        if (pending) {
          await Promise.race([
            pending.promise,
            new Promise<void>((r) => setTimeout(r, TIMELINE_CONTENT_WAIT_MS)),
          ]);
        }
      }
      if (ev.content === undefined) return { ok: false, seq, path: ev.path, relPath: ev.relPath };
      return { ok: true, seq, path: ev.path, relPath: ev.relPath, content: ev.content, ts: ev.ts, toolName: ev.toolName };
    });

    // ---- Modified list ----
    ipcMain.handle("modified:clear", (_e, terminalId: string) => {
      const inst = this.runtime.get(terminalId);
      if (!inst) return { ok: false, error: "terminal not found" };
      // Main owns the list: clearing only the renderer copy would resurrect
      // every entry on the next push.
      inst.modified.clear();
      this.send("modified:list", { instanceId: inst.id, files: [] });
      return { ok: true };
    });

    // ---- Change Review ----
    ipcMain.handle("review:baseline", async (_e, terminalId: string, path: string) => {
      const inst = this.runtime.get(terminalId);
      const workspace = inst ? this.workspaceById(inst.workspaceId) : null;
      const root = workspace?.root;
      const generation = workspace?.generation;
      const workspaceId = inst?.workspaceId;
      const live = () => !!inst && !inst.closed && this.runtime.get(terminalId) === inst
        && inst.workspaceId === workspaceId && this.workspaceById(inst.workspaceId) === workspace
        && workspace?.root === root && workspace?.generation === generation;
      const managed = inst ? await this.managedPath(path, inst.workspaceId) : null;
      if (!inst || !live() || !managed || managed.workspace !== workspace) return { status: "modified", baseline: undefined };
      return reviewBaseline(inst, managed.path, live);
    });
    ipcMain.handle("review:revert", (_e, terminalId: string, path: string) => this.revertReviewFile(terminalId, path));
    ipcMain.handle("review:accept-hunk", (_e, terminalId: unknown, path: unknown, hunk: unknown) =>
      this.reviewHunk("accept", terminalId, path, hunk));
    ipcMain.handle("review:revert-hunk", (_e, terminalId: unknown, path: unknown, hunk: unknown) =>
      this.reviewHunk("revert", terminalId, path, hunk));
    ipcMain.handle("review:suggest-commit", (_e, target: unknown) => this.suggestCommitForTarget(target));

    ipcMain.handle("file:open", (_e, absPath: unknown, owner: unknown, purpose: unknown) => {
      if (typeof absPath !== "string") return { ok: false, path: "", error: "invalid path" };
      if (purpose !== undefined && purpose !== "editor") return { ok: false, path: absPath, error: "invalid file purpose" };
      return this.openFileInEditor(absPath, owner, purpose);
    });
    ipcMain.handle("file:draft-claim", (_e, absPath: unknown, owner: unknown, modelId: unknown) => this.claimEditorDraft(absPath, owner, modelId));
    ipcMain.handle("file:save", (_e, absPath: unknown, content: unknown, owner: unknown, restore: unknown) =>
      this.saveEditorFile(absPath, content, owner, restore),
    );
    ipcMain.handle("file:drafts", (_e, projectId: unknown) => this.listEditorDrafts(projectId));
    ipcMain.handle("file:draft-checkpoint", (_e, token: unknown, revision: unknown, content: unknown, owner: unknown) => {
      const target = this.projectWorkspace(owner);
      if (!target) return { ok: false, error: "invalid project workspace" };
      return this.editorDraftSession.checkpoint(token, revision, content, { projectId: target.project.id, workspaceId: target.workspace.id });
    });
    ipcMain.handle("file:draft-release", (_e, token: unknown, owner: unknown) => {
      const target = this.projectWorkspace(owner);
      if (target) this.editorDraftSession.forget(token, { projectId: target.project.id, workspaceId: target.workspace.id });
    });

    ipcMain.handle("explorer:list-dir", (_e, owner: unknown, absPath: unknown) => {
      if (typeof absPath !== "string") return { entries: [], error: "invalid path" };
      return this.listDir(owner, absPath);
    });
    ipcMain.handle("explorer:create", async (_e, owner: unknown, relPath: unknown, kind: unknown) => {
      if (typeof relPath !== "string") return { ok: false, error: "invalid path" };
      if (kind !== "file" && kind !== "dir") return { ok: false, error: "kind must be file or dir" };
      return this.mutateExplorer(owner, async (workspace, live) => {
        const abs = await this.projectAbs(workspace, relPath);
        if (!live()) return { ok: false, error: "project is not open" };
        if (kind === "dir") {
          await mkdir(dirname(abs), { recursive: true });
          if (!live()) return { ok: false, error: "project is not open" };
          try {
            await mkdir(abs);
          } catch (err) {
            if (isErrno(err, "EEXIST")) return { ok: false, error: "destination already exists" };
            throw err;
          }
        } else {
          await mkdir(dirname(abs), { recursive: true });
          if (!live()) return { ok: false, error: "project is not open" };
          await this.createFileExclusive(abs);
        }
        return { ok: true };
      }).catch((err) => ({ ok: false, error: (err as Error).message }));
    });
    ipcMain.handle("explorer:rename", async (_e, owner: unknown, relPath: unknown, newName: unknown) => {
      if (typeof relPath !== "string") return { ok: false, error: "invalid path" };
      if (typeof newName !== "string" || !newName || newName.includes("/") || newName === "." || newName === "..") {
        return { ok: false, error: "invalid name" };
      }
      return this.mutateExplorer(owner, async (workspace, live) => {
        const abs = await this.projectEntryAbs(workspace, relPath);
        if (!live()) return { ok: false, error: "project is not open" };
        await renameBoundEntry(await this.canonicalPath(workspace.root), abs, join(dirname(abs), newName));
        return { ok: true };
      }).catch((err) => ({ ok: false, error: (err as Error).message }));
    });
    ipcMain.handle("explorer:delete", async (_e, owner: unknown, relPath: unknown) => {
      if (typeof relPath !== "string") return { ok: false, error: "invalid path" };
      return this.mutateExplorer(owner, async (workspace, live) => {
        const abs = await this.projectEntryAbs(workspace, relPath);
        if (!live()) return { ok: false, error: "project is not open" };
        await rm(abs, { recursive: true, force: true });
        return { ok: true };
      }).catch((err) => ({ ok: false, error: (err as Error).message }));
    });

    // Explorer clipboard paste. Copies (or moves, for a cut entry) the source
    // under the target directory; a name collision gets " copy" / " copy N".
    // An empty targetDirRel means the project root itself.
    //
    // Residual race (documented): unusedCopyDest checks, then the move/copy
    // acts, so a destination created concurrently in between still collides.
    // Deterministic collisions already get copy-names; a racy one fails
    // closed for moves (no-replace rename) and best-effort for copies
    // (errorOnExist is checked, not atomic).
    ipcMain.handle("explorer:paste", async (_e, owner: unknown, targetDirRel: unknown, srcRel: unknown, move: unknown) => {
      if (typeof targetDirRel !== "string" || typeof srcRel !== "string" || typeof move !== "boolean") {
        return { ok: false, error: "invalid arguments" };
      }
      if (!srcRel || srcRel === ".") return { ok: false, error: "invalid source" };
      return this.mutateExplorer(owner, async (workspace, live) => {
        const src = await this.projectEntryAbs(workspace, srcRel);
        let dirAbs: string;
        if (targetDirRel === "" || targetDirRel === ".") {
          dirAbs = await this.canonicalPath(workspace.root);
        } else {
          dirAbs = await this.projectAbs(workspace, targetDirRel);
        }
        // The paste target must be a directory.
        try {
          if (!(await stat(dirAbs)).isDirectory()) return { ok: false, error: "paste target is not a folder" };
        } catch {
          return { ok: false, error: "paste target is not a folder" };
        }
        // A folder cannot be pasted into itself or one of its descendants.
        if (dirAbs === src || dirAbs.startsWith(src + sep)) {
          return { ok: false, error: "cannot paste a folder into itself" };
        }
        const dest = this.unusedCopyDest(dirAbs, basename(src));
        if (!dest) return { ok: false, error: "destination already exists" };
        if (!live()) return { ok: false, error: "project is not open" };
        try {
          if (move) await renameBoundEntry(await this.canonicalPath(workspace.root), src, dest);
          else await cp(src, dest, { recursive: true, errorOnExist: true, force: false });
        } catch (err) {
          if (isErrno(err, "EEXIST")) return { ok: false, error: "destination already exists" };
          throw err;
        }
        return { ok: true, name: basename(dest) };
      }).catch((err) => ({ ok: false, error: (err as Error).message }));
    });

    // ---- Remote Companion ----
    ipcMain.handle("companion:status", () => this.companionStatus());
    ipcMain.handle("companion:pair-start", () => this.companionStartPairing());
    ipcMain.handle("companion:revoke-all", () => this.companionRevokeAll());
  }

  private async listEditorDrafts(projectId: unknown): Promise<{ ok: boolean; files: { path: string; owner: ProjectWorkspaceRef }[]; error?: string }> {
    const project = typeof projectId === "string" ? this.projects.get(projectId) : undefined;
    if (!project) return { ok: false, files: [], error: "project is not open" };
    const files: { path: string; owner: ProjectWorkspaceRef }[] = [];
    const errors = new Set<string>();
    try {
      for (const workspace of project.workspaces.values()) {
        const root = await this.canonicalPath(workspace.root);
        const drafts = await this.editorDrafts.list(root);
        if (drafts.unreadable) errors.add("Some recovery copies could not be read. They have been preserved.");
        for (const path of drafts.paths) {
          try {
            const managed = await this.managedPath(path, workspace.id);
            if (!managed || managed.workspace !== workspace) throw new Error("the file is no longer in this workspace");
            files.push({ path: managed.path, owner: { projectId: project.id, workspaceId: workspace.id } });
          } catch (error) {
            errors.add(`${basename(path)}: ${(error as Error).message}. The recovery copy has been preserved.`);
          }
        }
      }
      if (this.projects.get(project.id) !== project) return { ok: false, files: [], error: "project is not open" };
      return { ok: true, files, error: errors.size ? [...errors].join("; ") : undefined };
    } catch (error) {
      return { ok: false, files: [], error: (error as Error).message };
    }
  }

  private async claimEditorDraft(absPath: unknown, owner: unknown, modelId: unknown): Promise<{ ok: true; token: string; revision: number } | { ok: false; error: string }> {
    if (typeof absPath !== "string" || typeof modelId !== "string" || !/^[0-9a-f-]{36}$/.test(modelId)) {
      return { ok: false, error: "invalid editor model identity" };
    }
    const target = this.projectWorkspace(owner);
    if (!target) return { ok: false, error: "invalid project workspace" };
    const generation = this.rendererGeneration;
    try {
      const managed = await this.managedPath(absPath, target.workspace.id);
      if (!managed || managed.workspace !== target.workspace || managed.path !== absPath) {
        return { ok: false, error: "editor path identity changed" };
      }
      const root = await this.canonicalPath(target.workspace.root);
      if (generation !== this.rendererGeneration || this.projectWorkspace(owner)?.workspace !== target.workspace
        || this.projectIsSwitching(target.project.id)) {
        return { ok: false, error: "editor owner is no longer current" };
      }
      return { ok: true, ...this.editorDraftSession.issue(root, managed.path,
        { projectId: target.project.id, workspaceId: target.workspace.id }, modelId) };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }

  private async openFileInEditor(absPath: string, owner: unknown, purpose?: "editor"): Promise<EditorFileResult> {
    const target = this.projectWorkspace(owner);
    if (!target) return { ok: false, path: absPath, error: "invalid project workspace" };
    const managed = await this.managedPath(absPath, target.workspace.id);
    if (!managed) return { ok: false, path: absPath, error: "path is outside a managed workspace" };
    const kind = previewKind(managed.path);
    const readOnly = !managed.workspace.primary;
    const rendererGeneration = this.rendererGeneration;
    try {
      const draft = kind || purpose !== "editor" ? null
        : await this.editorDrafts.get(await this.canonicalPath(managed.workspace.root), managed.path);
      let recoveryDiskError: string | undefined;
      let deleted = false;
      const st = await stat(managed.path).catch((error: unknown) => {
        if (!draft) throw error;
        deleted = isErrno(error, "ENOENT");
        if (!deleted) recoveryDiskError = (error as Error).message;
        return null;
      });
      const recoverySaveBlocked = !!st && !st.isFile();
      if (recoverySaveBlocked && !draft) return { ok: false, path: managed.path, error: "not a file" };
      if (kind && st) {
        if (st.size > MAX_PREVIEW_FILE_SIZE) return { ok: false, path: managed.path, error: `file is too large to preview (${st.size} bytes)` };
        return { ok: true, path: managed.path, readOnly, preview: kind, version: st.mtimeMs };
      }
      let content = "";
      try {
        if (recoverySaveBlocked) throw new Error("the path is no longer a regular file; copy the recovered text to another file");
        if (st && st.size > MAX_OPEN_FILE_SIZE) throw new Error(`file is too large to open (${st.size} bytes)`);
        if (st) content = decodeEditorText(await readEditorFile(managed.path, MAX_OPEN_FILE_SIZE));
      } catch (error) {
        if (!draft) throw error;
        recoveryDiskError = (error as Error).message;
      }
      if (this.rendererGeneration !== rendererGeneration || this.projectWorkspace(owner)?.workspace !== managed.workspace) {
        return { ok: false, path: managed.path, error: "file owner is no longer current" };
      }
      const changedLines = managed.workspace.changeLines.get(managed.path);
      if (purpose !== "editor") return { ok: true, path: managed.path, readOnly, content, changedLines };
      return { ok: true, path: managed.path, readOnly, content,
        recoveredDraft: draft?.content, deleted, recoveryDiskError, recoverySaveBlocked, changedLines };
    } catch (err) {
      return { ok: false, path: managed.path, error: (err as Error).message };
    }
  }

  /** Serve image and PDF previews. Registered once, before the window loads. */
  private registerMediaProtocol(): void {
    protocol.handle("termina-media", (request) => this.handleMediaPreview(request));
  }

  /** Stream one image or PDF that belongs to an open workspace. */
  private async handleMediaPreview(request: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response(null, { status: 400 });
    }
    const absPath = url.searchParams.get("path");
    if (url.hostname !== "media" || !absPath || !previewKind(absPath) || absPath.includes("\0")) {
      return new Response(null, { status: 404 });
    }
    for (const project of this.projects.values()) {
      for (const ws of project.workspaces.values()) {
        const managed = await this.managedPath(absPath, ws.id);
        if (!managed || previewKind(managed.path) !== previewKind(absPath)) continue;
        const type = previewContentType(managed.path);
        if (!type) continue;
        try {
          const body = await readEditorFile(managed.path, MAX_PREVIEW_FILE_SIZE);
          return new Response(body, {
            headers: {
              "Content-Type": type,
              "X-Content-Type-Options": "nosniff",
              "Content-Length": String(body.byteLength),
              "Cache-Control": "no-store",
            },
          });
        } catch {
          return new Response(null, { status: 404 });
        }
      }
    }
    return new Response(null, { status: 404 });
  }

  /**
   * Crash-durable file replacement for main-owned writes (editor save,
   * flush-save, review revert, ack files): exclusive temp in the same
   * directory, fsync file, rename, fsync parent dir — the same sequence as
   * the prefs store and sidecar durable writes. Call inside the write-lease
   * hold where one applies. Pass the replaced file's permission bits to
   * preserve them across the new inode; the default fits new files.
   */
  private async durableReplaceFile(path: string, data: string | Buffer, mode?: number): Promise<void> {
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(temp, "wx", mode ?? 0o666);
      await handle.writeFile(data);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fsRename(temp, path);
      syncParentDir(path);
      // A crash between temp creation and rename orphans a
      // `<file>.<pid>.<uuid>.tmp` sibling: reap crash litter for this file
      // on every successful write (best-effort, never fails the write).
      await reapWriteTemps(path).catch(() => undefined);
    } catch (error) {
      try {
        await handle?.close();
      } catch {
        /* best-effort fd cleanup */
      }
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Write one editor buffer under an already-held write lease. Restore
   * recreates a missing regular file (and parents) then writes; ordinary
   * save still refuses a missing path. Non-regular leaves are refused
   * either way. Callers must hold the lease across this whole call.
   */
  private async writeLeasedEditorFile(path: string, content: string, restore: boolean): Promise<{ ok: boolean; error?: string }> {
    if (restore) {
      await mkdir(dirname(path), { recursive: true });
    }
    const st = await lstat(path).catch((err: unknown) => {
      if (isErrno(err, "ENOENT")) return null;
      throw err;
    });
    if (st === null) {
      if (!restore) return { ok: false, error: "path is not a regular file" };
    } else if (!st.isFile()) {
      return { ok: false, error: "path is not a regular file" };
    }
    await this.durableReplaceFile(path, content, st === null ? undefined : st.mode & 0o777);
    return { ok: true };
  }

  /**
   * Save one editor buffer. Holds a short write lease so a promotion apply
   * cannot land between the guard and the write, and re-checks the leaf
   * with lstat immediately before writing. Pass restore=true to recreate a
   * missing regular file under that same lease.
   */
  private async saveEditorFile(absPath: unknown, content: unknown, owner: unknown, restore: unknown): Promise<{ ok: boolean; error?: string }> {
    if (typeof absPath !== "string") return { ok: false, error: "invalid path" };
    if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_OPEN_FILE_SIZE) return { ok: false, error: "file content is too large" };
    const target = this.writableProjectWorkspace(owner);
    if ("error" in target) return { ok: false, error: target.error };
    const requester = `save:${randomUUID()}`;
    const lease = await this.acquireWriteLease(target.workspace.id, requester, 0);
    if (!lease.ok) return { ok: false, error: lease.error ?? "the workspace is busy" };
    try {
      const managed = await this.managedPath(absPath, target.workspace.id);
      if (!managed || managed.workspace.id !== target.workspace.id) return { ok: false, error: "path is outside the project workspace" };
      return await this.writeLeasedEditorFile(managed.path, content, restore === true);
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    } finally {
      this.releaseWriteLease(target.workspace.id, requester);
    }
  }

  /**
   * Apply one diff hunk to the Change Review baseline (accept) or to the file
   * (revert). Holds a short write lease and validates the hunk against the
   * current disk text before any state changes.
   */
  private async reviewHunk(
    direction: "accept" | "revert",
    terminalId: unknown,
    path: unknown,
    hunk: unknown,
  ): Promise<{ ok: boolean; baseline?: string; fullyAccepted?: boolean; fullyReverted?: boolean; error?: string }> {
    if (typeof terminalId !== "string" || typeof path !== "string" || !isReviewHunkSpec(hunk)) {
      return { ok: false, error: "invalid hunk review request" };
    }
    const inst = this.runtime.get(terminalId);
    if (!inst) return { ok: false, error: "terminal not found" };
    const requester = `revert:${randomUUID()}`;
    const lease = await this.acquireWriteLease(inst.workspaceId, requester, 0);
    if (!lease.ok) return { ok: false, error: lease.error ?? "the workspace is busy" };
    try {
      const managed = await this.managedPath(path, inst.workspaceId);
      if (!managed || managed.workspace.id !== inst.workspaceId) {
        return { ok: false, error: "path is outside the terminal workspace" };
      }
      const p = managed.path;
      const root = managed.workspace.canonicalRoot;
      if (this.sourceAdmissions.writerAt(root)) {
        return { ok: false, error: "the source has an active writer; wait for it to finish" };
      }
      const pending = inst.baselineFills.get(p);
      if (pending) await pending;
      const diskText = decodeEditorText(await readEditorFile(p, MAX_OPEN_FILE_SIZE));
      if (direction === "accept") {
        const res = acceptReviewHunkOnInstance({
          inst,
          path: p,
          diskText,
          hunk,
          setBaseline: (target, value, stateId) => this.setBaseline(inst, target, value, stateId),
        });
        if (!res.ok) return res;
        if (res.modifiedChanged) this.send("modified:list", { instanceId: inst.id, files: [...inst.modified.values()] });
        return { ok: true, baseline: res.baseline, fullyAccepted: res.fullyAccepted };
      }
      const res = await revertReviewHunkOnInstance({
        inst,
        root,
        path: p,
        diskText,
        hunk,
        deleteBaseline: (target) => this.deleteBaseline(inst, target),
        revertFile: revertReviewedFile,
        readEntryState: async (target) => (await readPromotionEntry(target)).state,
      });
      if (!res.ok) return res;
      if (res.modifiedChanged) this.send("modified:list", { instanceId: inst.id, files: [...inst.modified.values()] });
      return { ok: true, fullyReverted: res.fullyReverted };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    } finally {
      this.releaseWriteLease(inst.workspaceId, requester);
    }
  }

  /**
   * Draft a commit message for a terminal's modified files or one worldline
   * candidate. Read-only: it never writes files or Git state. Validation is
   * explicit because the target crosses IPC as an unknown value.
   */
  private async suggestCommitForTarget(target: unknown): Promise<SuggestCommitResult> {
    if (!isRecord(target)) return { ok: false, error: "invalid commit suggestion target" };
    if (target.kind === "terminal") {
      if (typeof target.terminalId !== "string") return { ok: false, error: "invalid commit suggestion target" };
      const inst = this.runtime.get(target.terminalId);
      const workspace = inst ? this.workspaceOfTerminal(inst) : null;
      if (!inst || !workspace) return { ok: false, error: "terminal not found" };
      if (inst.modified.size === 0) return { ok: false, error: "no modified files to summarize" };
      const files: CommitDiffFile[] = [];
      for (const [p, mod] of inst.modified) {
        // A lazy baseline capture may still be running: wait for it so the
        // draft never sees a half-known before side.
        await inst.baselineFills.get(p);
        const baseline = inst.baselines.get(p);
        const before = baseline === undefined || baseline === null ? null : baseline;
        let after: string | null = null;
        if (mod.status !== "deleted") {
          try {
            after = (await readEditorFile(p, MAX_OPEN_FILE_SIZE)).toString("utf8");
          } catch {
            after = null;
          }
        }
        files.push({ relPath: mod.relPath, before, after, status: mod.status });
      }
      const recentSubjects = await gitRepoLog(workspace.canonicalRoot, 5).catch(() => []);
      return suggestCommitMessage({
        coreBinary: coreEngineBinary(),
        baseEnv: cleanEnv(),
        files,
        recentSubjects,
        model: inst.model,
      });
    }
    if (target.kind === "worldline") {
      if (
        typeof target.comparisonId !== "string"
        || (target.label !== "A" && target.label !== "B")
      ) {
        return { ok: false, error: "invalid commit suggestion target" };
      }
      const manager = this.projectOfComparison(target.comparisonId)?.worldlines;
      if (!manager) return { ok: false, error: "worldlines unavailable" };
      const gathered = await manager.gatherCommitDiffInputs(target.comparisonId, target.label);
      if (!gathered.ok) return gathered;
      const recentSubjects = await gitRepoLog(gathered.root, 5).catch(() => []);
      return suggestCommitMessage({
        coreBinary: coreEngineBinary(),
        baseEnv: cleanEnv(),
        files: gathered.files,
        recentSubjects,
        model: gathered.model,
      });
    }
    return { ok: false, error: "invalid commit suggestion target" };
  }

  /**
   * Restore one Change Review file to its pre-run baseline. Holds a short
   * write lease; restores byte-exact start-state blob bytes with a stored
   * string fallback; refuses non-regular files.
   */
  private async revertReviewFile(terminalId: string, path: string): Promise<{ ok: boolean; error?: string }> {
    const inst = this.runtime.get(terminalId);
    if (!inst) return { ok: false, error: "terminal not found" };
    const requester = `revert:${randomUUID()}`;
    const lease = await this.acquireWriteLease(inst.workspaceId, requester, 0);
    if (!lease.ok) return { ok: false, error: lease.error ?? "the workspace is busy" };
    try {
      const managed = await this.managedPath(path, inst.workspaceId);
      if (!managed || managed.workspace.id !== inst.workspaceId) return { ok: false, error: "path is outside the terminal workspace" };
      const p = managed.path;
      const b = inst.baselines.get(p);
      if (b === undefined) return { ok: false, error: "no baseline captured for this file" };
      const root = managed.workspace.canonicalRoot;
      if (this.sourceAdmissions.writerAt(root)) return { ok: false, error: "the source has an active writer; wait for it to finish before reverting" };
      const reviewed = inst.reviewStates.get(p);
      if (!reviewed) return { ok: false, error: "the last edit could not be verified; review the current file before reverting" };
      if (b === null) {
        await revertReviewedFile(root, p, reviewed, null);
        this.deleteBaseline(inst, p);
        return { ok: true };
      }
      // Restore start-state bytes, which stay exact for binary files. The
      // stored string is the fallback when no anchor or blob is available.
      let data: Buffer | string = b;
      const anchor = inst.baselineStates.get(p);
      if (typeof anchor === "string") {
        try {
          const store = await this.projectOfTerminal(terminalId)?.storePromise;
          const rel = relative(await this.canonicalPath(managed.workspace.root), p);
          if (store && rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
            const blob = await store.readBlob(anchor, rel);
            if (blob !== null) data = blob;
          }
        } catch (err) {
          console.warn(`[main] review revert: blob read failed for ${p} (anchor ${anchor}): ${(err as Error).message}`);
        }
      }
      await revertReviewedFile(root, p, reviewed, data);
      this.deleteBaseline(inst, p);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    } finally {
      this.releaseWriteLease(inst.workspaceId, requester);
    }
  }

  /** Restore one real captured file, never a reconstructed Timeline preview or a whole tree. */
  private async restoreTimelineFile(terminalId: unknown, generation: unknown, seq: unknown): Promise<{ ok: boolean; error?: string }> {
    if (typeof terminalId !== "string" || !Number.isSafeInteger(generation) || !Number.isSafeInteger(seq)) {
      return { ok: false, error: "invalid timeline moment" };
    }
    const inst = this.runtime.get(terminalId);
    if (!inst || inst.closed || inst.generation !== generation) return { ok: false, error: "the terminal is no longer available" };
    const workspace = this.workspaceOfTerminal(inst);
    const project = this.projectOfTerminal(terminalId);
    const ev = inst.timeline.find(event => event.seq === seq);
    if (!workspace?.primary || !project) return { ok: false, error: "restore is only available in the primary project" };
    if (!ev || (ev.t !== "tool" && ev.t !== "change") || !ev.path || !ev.stateId || ev.evicted) {
      return { ok: false, error: "this file has no retained capture for that moment" };
    }
    const stateId = ev.stateId;
    const path = ev.path;
    const workspaceGeneration = workspace.generation;
    const requester = `timeline-restore:${randomUUID()}`;
    const lease = await this.acquireWriteLease(workspace.id, requester, 0);
    if (!lease.ok) return { ok: false, error: "the project is busy; try again when file operations finish" };
    const live = (): boolean => !this.disposed && !inst.closed && this.runtime.get(terminalId) === inst
      && inst.generation === generation && inst.workspaceId === workspace.id && workspace.generation === workspaceGeneration
      && this.explorerWorkspaceIsLive(project.id, project, workspace, requester)
      && inst.timeline.includes(ev) && ev.path === path && ev.stateId === stateId && !ev.evicted;
    try {
      if (!live()) return { ok: false, error: "the timeline moment is no longer available" };
      if (this.sourceAdmissions.writerAt(workspace.canonicalRoot)) return { ok: false, error: "wait for the source writer to finish before restoring" };
      const managed = await this.managedPath(path, workspace.id, true);
      if (!managed || managed.path !== path || managed.workspace !== workspace) return { ok: false, error: "the captured path is no longer a regular project path" };
      const expected = (await readPromotionEntry(path)).state;
      if (expected.type !== "file" && expected.type !== "missing") return { ok: false, error: "path is not a regular file" };
      const store = await project.storePromise;
      if (!store) return { ok: false, error: "the captured source is unavailable" };
      const rel = relative(workspace.canonicalRoot, path).split(sep).join("/");
      if (await store.symlinkTarget(stateId, rel) !== null) return { ok: false, error: "the capture is a symbolic link, not file content" };
      const content = await store.readBlob(stateId, rel);
      if (content === null) return { ok: false, error: "no file content was captured at this moment" };
      if (!live() || this.sourceAdmissions.writerAt(workspace.canonicalRoot)) return { ok: false, error: "the source changed while preparing the restore" };
      await revertReviewedFile(workspace.canonicalRoot, path, expected, content);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      this.releaseWriteLease(workspace.id, requester);
    }
  }

  /**
   * Parse a folder or file argument passed via CLI (e.g. `termina .` or `termina /path/to/folder`).
   * Ignores Electron switches and macOS process flags (e.g. -psn_...).
   */
  parseTargetCwdFromArgv(argv: string[], fallbackCwd = process.cwd()): string | null {
    return parseTargetCwdFromArgv(argv, fallbackCwd, app.isPackaged);
  }

  // ---------------------------------------------------------- cli control ---

  /**
   * The project a CLI request belongs to: the requesting terminal's owner
   * first, then the longest open root containing `cwd`, then the displayed
   * project.
   */
  private async resolveCliProject(cwd: string, terminalId?: string): Promise<ProjectState | null> {
    if (terminalId) {
      const project = this.projectOfTerminal(terminalId);
      if (project) return project;
    }
    const canonical = await this.canonicalPath(cwd).catch(() => cwd);
    return matchLongestProjectRoot(this.projects.values(), canonical) ?? this.project();
  }

  /**
   * Register a resolver for the next non-running verdict of one terminal's
   * Verify run. Callers cancel when the run never starts.
   */
  private waitForVerifyCompletion(terminalId: string): { promise: Promise<VerifyInfo>; cancel: () => void } {
    let resolve!: (verify: VerifyInfo) => void;
    const promise = new Promise<VerifyInfo>((done) => { resolve = done; });
    const waiters = this.verifyWaiters.get(terminalId) ?? new Set<(verify: VerifyInfo) => void>();
    waiters.add(resolve);
    this.verifyWaiters.set(terminalId, waiters);
    const cancel = (): void => {
      const current = this.verifyWaiters.get(terminalId);
      if (!current?.delete(resolve)) return;
      if (current.size === 0) this.verifyWaiters.delete(terminalId);
    };
    return { promise, cancel };
  }

  /** Open a file or folder requested through `termina open`. */
  private async handleCliOpen(req: Extract<CliCommandRequest, { type: "open" }>): Promise<CliResponseEnvelope> {
    if (this.initialRestorePromise) await this.initialRestorePromise;
    const parsed = parseOpenTarget(req.target, req.cwd, existsSync);
    // canonicalPath resolves the longest existing ancestor, so a symlinked
    // parent (/tmp -> /private/tmp) is canonical even for a new file.
    const canonicalTarget = await this.canonicalPath(parsed.path);
    const isDir = await stat(parsed.path).then((info) => info.isDirectory(), () => false);
    let project = matchLongestProjectRoot(this.projects.values(), canonicalTarget);
    if (!project) {
      const folderToOpen = isDir ? parsed.path : dirname(parsed.path);
      const folderExists = await stat(folderToOpen).then((info) => info.isDirectory(), () => false);
      if (!folderExists) return { ok: false, exitCode: 2, error: `Path not found: ${parsed.path}` };
      try {
        await this.openProjectAt(folderToOpen);
      } catch (error) {
        console.warn(`[main] could not open ${folderToOpen} for the CLI: ${(error as Error).message}`);
      }
      project = matchLongestProjectRoot(this.projects.values(), canonicalTarget);
      if (!project) return { ok: false, exitCode: 2, error: `Could not open project for ${parsed.path}` };
    }
    if (project.id !== this.activeProjectId) await this.activateProject(project.id);
    if (!req.noFocus) this.revealWindowForSheet();
    if (isDir) {
      return { ok: true, exitCode: 0, message: project.cwd, data: { projectId: project.id, path: project.cwd } };
    }
    const workspace = this.primaryWorkspace(project);
    const workspaceRoot = await this.canonicalPath(workspace?.root ?? project.cwd);
    const rel = relative(workspaceRoot, canonicalTarget);
    const relPath = rel.startsWith("..") || isAbsolute(rel) ? canonicalTarget : rel;
    this.send("editor:open-file", {
      projectId: project.id,
      workspaceId: workspace?.id ?? "",
      path: relPath,
      ...(parsed.line !== undefined ? { line: parsed.line } : {}),
      ...(parsed.column !== undefined ? { column: parsed.column } : {}),
      focus: !req.noFocus,
    });
    return {
      ok: true,
      exitCode: 0,
      message: parsed.path,
      data: { projectId: project.id, path: relPath, line: parsed.line, column: parsed.column },
    };
  }

  /** Run (and optionally wait for) Verify for a project's agent terminal. */
  private async handleCliVerify(req: Extract<CliCommandRequest, { type: "verify" }>): Promise<CliResponseEnvelope> {
    if (this.initialRestorePromise) await this.initialRestorePromise;
    let owner: AgentTerminalInstance | null = null;
    if (req.terminalId) {
      const inst = this.runtime.get(req.terminalId);
      if (inst && !inst.closed && inst.type === "agent") owner = inst;
    }
    if (!owner) {
      const project = await this.resolveCliProject(req.cwd, req.terminalId);
      if (!project) return { ok: false, exitCode: 2, error: "No matching open project found" };
      owner = [...this.runtime.values()].find((t) => !t.closed && t.type === "agent" && t.projectId === project.id) ?? null;
      if (!owner) return { ok: false, exitCode: 2, error: "No agent terminal found in project to run Verify" };
    }
    if (!req.wait) {
      const res = await this.runVerify(owner.id);
      if (!res.ok) return { ok: false, exitCode: 2, error: res.error ?? "Verify could not start" };
      return { ok: true, exitCode: 0, message: "Verify started", data: { terminalId: owner.id, state: "running" } };
    }
    // Attach before starting so a fast verdict cannot land unobserved.
    const waiter = this.waitForVerifyCompletion(owner.id);
    const res = await this.runVerify(owner.id);
    if (!res.ok) {
      waiter.cancel();
      return { ok: false, exitCode: 2, error: res.error ?? "Verify could not start" };
    }
    const verify = await waiter.promise;
    const exitCode = verifyStateToExitCode(verify.state);
    return {
      ok: verify.state === "pass",
      exitCode,
      message: verify.summary ?? verify.state,
      ...(verify.state !== "pass" ? { error: verify.summary ?? verify.state } : {}),
      data: { terminalId: owner.id, ...verify },
    };
  }

  /** Open a localhost URL in the preview pane on behalf of `termina preview`. */
  private async handleCliPreview(req: Extract<CliCommandRequest, { type: "preview" }>): Promise<CliResponseEnvelope> {
    if (this.initialRestorePromise) await this.initialRestorePromise;
    const normalized = normalizePreviewUrl(req.url);
    if (!normalized.ok) return { ok: false, exitCode: 2, error: normalized.error };
    const project = await this.resolveCliProject(req.cwd, req.terminalId);
    if (!project) return { ok: false, exitCode: 2, error: "Open a project first" };
    if (project.id !== this.activeProjectId) await this.activateProject(project.id);
    this.revealWindowForSheet();
    const preview = this.ensureWebPreview();
    if (!preview) return { ok: false, exitCode: 2, error: "Web Preview is unavailable" };
    const result = await preview.open(project.id, normalized.url);
    if (!result.ok) return { ok: false, exitCode: 2, error: result.error };
    this.send("preview:open-tab", { projectId: project.id, previewId: result.previewId, url: result.url });
    return {
      ok: true,
      exitCode: 0,
      message: result.url,
      data: { projectId: project.id, previewId: result.previewId, url: result.url },
    };
  }

  /** Work overview for `termina attention`. */
  private async handleCliAttention(): Promise<CliResponseEnvelope> {
    if (this.initialRestorePromise) await this.initialRestorePromise;
    return { ok: true, exitCode: 0, data: this.workOverview() };
  }

  // ------------------------------------------------------- remote companion --

  private companionAssetsDir(): string {
    return app.isPackaged
      ? join(process.resourcesPath, "companion")
      : join(__dirname, "..", "companion");
  }

  private ensureCompanionServer(): CompanionServer {
    if (this.companionServer) return this.companionServer;
    this.companionServer = new CompanionServer({
      assetsDir: this.companionAssetsDir(),
      handlers: {
        getAttention: () => this.companionAttention(),
        getTerminalSummary: (terminalId) => this.companionTerminalSummary(terminalId),
        resolveIntervention: (input) => this.companionResolveIntervention(input),
        sendPrompt: (input) => this.companionSendPrompt(input),
        runVerify: (input) => this.companionRunVerify(input),
      },
    });
    return this.companionServer;
  }

  private async syncCompanionServer(): Promise<void> {
    if (!this.preferences.companionEnabled || this.disposed) {
      this.companionStartError = null;
      const existing = this.companionServer;
      if (existing) await existing.stop().catch(() => undefined);
      return;
    }
    const server = this.ensureCompanionServer();
    try {
      await server.start({
        bindMode: this.preferences.companionBindMode,
        port: this.preferences.companionPort,
      });
      this.companionStartError = null;
    } catch (error) {
      await server.stop().catch(() => undefined);
      this.companionStartError = (error as Error).message;
      console.warn(`[main] companion server could not start: ${this.companionStartError}`);
    }
  }

  private companionStatus(): CompanionStatus {
    const base: CompanionStatus = this.companionServer?.status(this.preferences.companionEnabled) ?? {
      enabled: this.preferences.companionEnabled,
      running: false,
      bindMode: this.preferences.companionBindMode,
      port: this.preferences.companionPort,
      url: null,
      activeSessions: 0,
      activePairing: null,
    };
    if (this.companionStartError && !base.running && this.preferences.companionEnabled) {
      return { ...base, note: this.companionStartError };
    }
    return base;
  }

  private companionStartPairing(): { ok: true; pairing: CompanionPairingInfo } | { ok: false; error: string } {
    if (!this.preferences.companionEnabled || !this.companionServer) {
      return { ok: false, error: "Enable Remote Companion before pairing." };
    }
    return this.companionServer.startPairing();
  }

  private companionRevokeAll(): { ok: true; revoked: number } {
    return { ok: true, revoked: this.companionServer?.revokeAllSessions() ?? 0 };
  }

  private companionAttention(): CompanionAttentionPayload {
    const terminals: CompanionTerminalBrief[] = [];
    const projectStats = new Map<string, { projectId: string; name: string; working: number; attentionCount: number }>();
    for (const project of this.projects.values()) {
      projectStats.set(project.id, {
        projectId: project.id,
        name: basename(project.cwd),
        working: 0,
        attentionCount: 0,
      });
    }
    for (const inst of this.runtime.values()) {
      if (inst.closed || inst.pty.hasExited) continue;
      if (inst.type !== "agent" && !inst.observesExternalHooks) continue;
      const project = this.projectOfTerminal(inst.id);
      if (!project) continue;
      const view = activityView(activityFor(this.activityInputs.get(inst.id) ?? emptyActivityInput()));
      const verifyState = inst.type === "agent" ? inst.verify.state : "untested";
      const stats = projectStats.get(project.id);
      if (stats) {
        if (view.state === "working") stats.working++;
        if (view.state === "blocked" || verifyState === "fail" || verifyState === "timeout") {
          stats.attentionCount++;
        }
      }
      terminals.push({
        terminalId: inst.id,
        generation: inst.generation,
        projectId: project.id,
        projectName: basename(project.cwd),
        type: inst.type,
        ...(inst.externalCli ? { externalCli: inst.externalCli } : {}),
        model: inst.model,
        state: view.state,
        reason: view.reason,
        verifyState,
        intervention: view.intervention,
      });
    }
    return {
      generatedAt: Date.now(),
      projects: [...projectStats.values()],
      terminals,
    };
  }

  private companionTerminalSummary(terminalId: string): CompanionTerminalSummary | null {
    const inst = this.runtime.get(terminalId);
    if (!inst || inst.closed || inst.pty.hasExited) return null;
    if (inst.type !== "agent" && !inst.observesExternalHooks) return null;
    const project = this.projectOfTerminal(terminalId);
    if (!project) return null;
    const view = activityView(activityFor(this.activityInputs.get(inst.id) ?? emptyActivityInput()));
    const modifiedFiles = [...inst.modified.values()]
      .filter((f): f is typeof f & { status: "created" | "modified" } => f.status === "created" || f.status === "modified")
      .slice(0, 64)
      .map((f) => ({ relPath: f.relPath, status: f.status }));
    const recentTimeline: CompanionTimelineStep[] = inst.timeline.slice(-12).map((ev) => ({
      seq: ev.seq,
      t: ev.t,
      ts: ev.ts,
      ...(ev.toolName ? { toolName: ev.toolName } : {}),
      ...(ev.relPath ? { relPath: ev.relPath } : {}),
      ...(ev.status ? { status: ev.status } : {}),
    }));
    return {
      terminalId: inst.id,
      generation: inst.generation,
      projectId: project.id,
      projectName: basename(project.cwd),
      type: inst.type,
      ...(inst.externalCli ? { externalCli: inst.externalCli } : {}),
      model: inst.model,
      state: view.state,
      reason: view.reason,
      intervention: view.intervention,
      verify: {
        state: inst.type === "agent" ? inst.verify.state : "untested",
        command: inst.type === "agent" ? inst.verify.command : null,
        summary: inst.type === "agent" ? inst.verify.summary : null,
      },
      modifiedFiles,
      recentTimeline,
    };
  }

  private async companionResolveIntervention(input: {
    requestId: string;
    terminalId: string;
    generation: number;
    command: string;
  }): Promise<CompanionActionResult> {
    if (this.disposed) return { ok: false, status: 409, error: "Termina is closing" };
    const inst = this.runtime.get(input.terminalId);
    if (!inst || inst.closed || inst.pty.hasExited || inst.type !== "agent") {
      return { ok: false, status: 404, error: "terminal not found" };
    }
    if (inst.generation !== input.generation) {
      return { ok: false, status: 409, error: "terminal generation changed" };
    }
    if (!this.runtime.hasMutationViewer(inst)) {
      return { ok: false, status: 403, error: "terminal has no active mutation viewer" };
    }
    const view = activityView(activityFor(this.activityInputs.get(inst.id) ?? emptyActivityInput()));
    const iv = view.intervention;
    if (!iv || iv.requestId !== input.requestId || iv.resolvableRemotely !== true
      || !iv.choices?.some((choice) => choice.command === input.command)) {
      return { ok: false, status: 409, error: "intervention is no longer active or cannot be resolved remotely" };
    }
    try {
      await durableAtomicWrite(
        ackPath(this.eventsDirOf(inst), inst.id, input.requestId),
        JSON.stringify({ ok: true, requestId: input.requestId, command: input.command }),
      );
      return { ok: true };
    } catch (error) {
      return { ok: false, status: 409, error: (error as Error).message };
    }
  }

  private async companionSendPrompt(input: {
    terminalId: string;
    generation: number;
    text: string;
  }): Promise<CompanionActionResult> {
    if (this.disposed) return { ok: false, status: 409, error: "Termina is closing" };
    const inst = this.runtime.get(input.terminalId);
    if (!inst || inst.closed || inst.pty.hasExited || inst.type !== "agent") {
      return { ok: false, status: 404, error: "terminal not found" };
    }
    if (this.workspaceOfTerminal(inst)?.primary !== true) {
      return { ok: false, status: 403, error: "only primary agent terminals accept remote prompts" };
    }
    if (inst.generation !== input.generation) {
      return { ok: false, status: 409, error: "terminal generation changed" };
    }
    if (!this.runtime.hasMutationViewer(inst)) {
      return { ok: false, status: 403, error: "terminal has no active mutation viewer" };
    }
    const view = activityView(activityFor(this.activityInputs.get(inst.id) ?? emptyActivityInput()));
    if (view.state !== "idle" || inst.busy) {
      return { ok: false, status: 409, error: "terminal is busy or waiting for attention" };
    }
    const cleaned = input.text.replace(/\0/g, "").replace(/\x1b\[201~/g, "");
    if (!cleaned.trim()) return { ok: false, status: 400, error: "prompt text cannot be empty" };
    const written = this.writeTerminalInput(inst.id, `\x1b[200~${cleaned}\x1b[201~\r`);
    return written.ok ? { ok: true } : { ok: false, status: 409, error: written.error ?? "could not write to terminal" };
  }

  private async companionRunVerify(input: { terminalId: string }): Promise<CompanionActionResult> {
    if (this.disposed) return { ok: false, status: 409, error: "Termina is closing" };
    const inst = this.runtime.get(input.terminalId);
    if (!inst || inst.closed || inst.type !== "agent") {
      return { ok: false, status: 404, error: "terminal not found" };
    }
    if (this.workspaceOfTerminal(inst)?.primary !== true) {
      return { ok: false, status: 403, error: "only primary agent terminals can run Verify remotely" };
    }
    if (!this.runtime.hasMutationViewer(inst)) {
      return { ok: false, status: 403, error: "terminal has no active mutation viewer" };
    }
    const res = await this.runVerify(inst.id);
    return res.ok ? { ok: true } : { ok: false, status: 409, error: res.error ?? "Verify could not start" };
  }

  // ---------------------------------------------------------------- boot ----

  async start(): Promise<void> {
    // Publish the restoration barrier before the first await. open-file,
    // second-instance and the renderer's project:list can all arrive while
    // boot I/O runs, and must wait instead of opening beside the restore.
    let beginRestore!: (restore: Promise<void>) => void;
    this.initialRestorePromise = new Promise<void>((resolve) => { beginRestore = resolve; });
    try {
      // An e2e run must not take over the Dock either; the window stays hidden.
      if (E2E_HIDDEN_WINDOW) app.dock?.hide();
      // Core session admission is descriptor-bound and intentionally refuses to
      // create its own root. Establish the app-owned root before any restored
      // core terminal or session fork can inspect it.
      await mkdir(this.coreSessionRoot(), { recursive: true, mode: 0o700 });
      const [canonicalWorldsRoot, loadedPreferences] = await Promise.all([
        // Candidate workspace scopes inherit this canonical app-owned ancestor.
        this.canonicalPath(this.worldsRoot),
        this.preferencesStore.load(),
        // The launch scratch cleanup is native-bound and asynchronous.  A
        // changed events root/ancestor is retained until provenance is repaired.
        this.prepareEventsDir().then(() => this.cleanupStaleDispatchFiles()),
      ]);
      this.worldsRoot = canonicalWorldsRoot;
      this.preferences = loadedPreferences;
      this.shortcutMap = { ...this.preferences.shortcuts };
      this.menuCache = [null, null];
      this.appUpdater = createAppUpdater({
        send: (state) => {
          this.send("update:state", state);
          this.applyUpdateMenu();
        },
      });
      this.registerIpc();
      try {
        this.cliServer = await CliControlServer.start(this.userDataDir, {
          open: (req) => this.handleCliOpen(req),
          verify: (req) => this.handleCliVerify(req),
          preview: (req) => this.handleCliPreview(req),
          attention: () => this.handleCliAttention(),
        });
      } catch (error) {
        console.warn(`[main] cli control server could not start: ${(error as Error).message}`);
      }
      await this.syncCompanionServer();
      this.registerMediaProtocol();
      this.startLoginHintWatch();
      void detectShells();
      // Check if a directory was passed via CLI (`termina .`), open-file, or test fixture.
      const cliTarget = this.parseTargetCwdFromArgv(process.argv);
      if (pendingOpenPromise) {
        await pendingOpenPromise;
        pendingOpenPromise = null;
      }
      const initial = cliTarget ?? pendingOpenPath ?? process.env.TERMINA_INITIAL_CWD;
      pendingOpenPath = null;
      const initialCwd = initial ? await stat(initial).then(() => initial, () => null) : null;
      this.tailer.onEvent = (id, event) => this.enqueueSidecarEvent(id, event);
      this.bindSidecarHold(this.tailer);
      this.tailer.start();
      this.schedules.start();
      // The window still opens immediately; only hydration waits for restoration.
      const windowReady = this.createWindow().then(() => { this.appUpdater?.start(); });
      beginRestore(windowReady.then(() => this.restoreInitialProjects(initialCwd, cliTarget)));
      await windowReady;
    } catch (err) {
      // A failed boot must not leave quit and gated IPC waiting forever.
      beginRestore(Promise.resolve());
      throw err;
    }
  }

  /** Asynchronously restore open projects and their terminals on boot. */
  private async restoreInitialProjects(initialCwd: string | null, cliTarget: string | null): Promise<void> {
    // Every gated IPC awaits this restore. One project that cannot open must
    // not reject it, or Open and project:list fail for the whole session.
    const open = async (root: string): Promise<void> => {
      try {
        await this.openProject(root);
      } catch (err) {
        console.warn(`[main] could not restore project ${root}: ${(err as Error).message}`);
      }
    };
    // Each open persists the then-open list and focus. Read the stored
    // session once, before the first open rewrites it.
    const { openProjects, activeProject } = this.preferences;
    this.bootProjectRoots = openProjects;
    this.absentProjectRoots = new Set(openProjects);
    this.restoringProjects = true;
    try {
      if (initialCwd) {
        if (process.env.TERMINA_INITIAL_CWD && !cliTarget) {
          await open(initialCwd);
        } else {
          const canonicalInitial = await this.canonicalPath(initialCwd);
          const stored: { root: string; canonical: string }[] = [];
          for (const root of openProjects) {
            try {
              if (!(await stat(root)).isDirectory()) continue;
              stored.push({ root, canonical: await this.canonicalPath(root) });
            } catch {
              continue;
            }
          }
          if (stored.some((s) => s.canonical === canonicalInitial)) {
            // Reopen in stored order so tab order survives, then refocus the target.
            for (const s of stored) await open(s.root);
            const focus = [...this.projects.values()].find((p) => p.canonicalRoot === canonicalInitial);
            if (focus && focus.id !== this.activeProjectId) {
              try {
                await this.activateProject(focus.id);
              } catch (err) {
                console.warn(`[main] could not refocus project ${focus.id}: ${(err as Error).message}`);
              }
            }
          } else {
            for (const s of stored) await open(s.root);
            await open(initialCwd);
          }
        }
      } else {
        // Restore the projects from the last session before the window loads.
        // Missing or non-directory paths are skipped for this launch and keep
        // their stored slot: they may be unmounted volumes. Tabs reopen in stored order; the
        // stored focus is applied afterwards so order and focus stay stable.
        for (const root of openProjects) {
          try {
            if (!(await stat(root)).isDirectory()) continue;
          } catch {
            continue;
          }
          await open(root);
        }
        const focusRoot = activeProject;
        if (focusRoot) {
          const focus = [...this.projects.values()].find((p) => p.canonicalRoot === focusRoot);
          if (focus && focus.id !== this.activeProjectId) {
            try {
              await this.activateProject(focus.id);
            } catch (err) {
              console.warn(`[main] could not refocus project ${focusRoot}: ${(err as Error).message}`);
            }
          }
        }
      }
    } catch (err) {
      console.warn(`[main] project restore stopped: ${(err as Error).message}`);
    } finally {
      this.restoringProjects = false;
      if (typeof this.persistOpenProjects === "function") void this.persistOpenProjects();
      this.sendInstances();
    }
  }

  /** Write project-tab order. The next launch reopens `openProjects` in this sequence. */
  private reorderProjects(ids: unknown): { ok: boolean } {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) return { ok: false };
    const current = [...this.projects.keys()];
    const next = reorderPermutation(current, ids as string[]);
    if (!next) return { ok: false };
    if (next.every((id, index) => id === current[index])) return { ok: true };
    const ordered = next.map((id) => this.projects.get(id)!);
    for (const id of next) this.projects.delete(id);
    for (const project of ordered) this.projects.set(project.id, project);
    void this.persistOpenProjects();
    return { ok: true };
  }

  /** Write one project's terminal-tab order. The roster restores tabs in this sequence. */
  private reorderProjectTerminals(projectId: unknown, ids: unknown): { ok: boolean } {
    if (typeof projectId !== "string" || !Array.isArray(ids) || ids.some((id) => typeof id !== "string")) return { ok: false };
    const project = this.projects.get(projectId);
    if (!project) return { ok: false };
    const current = [...project.terminalIds];
    const next = reorderPermutation(current, ids as string[]);
    if (!next) return { ok: false };
    if (next.every((id, index) => id === current[index])) return { ok: true };
    project.terminalIds.clear();
    for (const id of next) project.terminalIds.add(id);
    if (!this.projectIsSwitching(project.id)) this.saveTerminalRoster(project);
    return { ok: true };
  }

  /** Record the open projects so the next launch restores them. */
  private persistOpenProjects(): Promise<void> {
    // Stored in tab order; focus rides separately so a relaunch keeps both.
    const activeRoot = this.activeProjectId ? this.projects.get(this.activeProjectId)?.canonicalRoot ?? null : null;
    const open = [...this.projects.values()].map((p) => p.canonicalRoot);
    for (const root of open) this.absentProjectRoots.delete(root);
    const ordered = storedProjectOrder(open, this.absentProjectRoots, this.bootProjectRoots, MAX_OPEN_PROJECTS);
    if (JSON.stringify(ordered) === JSON.stringify(this.preferences.openProjects)
      && activeRoot === this.preferences.activeProject) return Promise.resolve();
    return this.commitPreferencePatch({ openProjects: ordered, activeProject: activeRoot }, false).then(
      () => undefined,
      (err) => {
        console.warn(`[main] project list save failed: ${(err as Error).message}`);
      },
    );
  }

  private async checkAppUpdateFromMenu(): Promise<void> {
    const win = this.win && !this.win.isDestroyed() ? this.win : undefined;
    if (!app.isPackaged) {
      const payload = {
        type: "info" as const,
        title: "Check for Updates",
        message: `Termina ${app.getVersion()} is up to date`,
        detail: "This launch does not auto-update. Install Termina from GitHub Releases to receive packaged updates.",
      };
      if (win) await dialog.showMessageBox(win, payload);
      else await dialog.showMessageBox(payload);
      return;
    }

    const state = await this.appUpdater?.check();
    if (!state) return;
    if (state.status === "current") {
      const payload = {
        type: "info" as const,
        title: "Check for Updates",
        message: "You're up to date!",
        detail: `Termina ${state.currentVersion} is currently the newest version available.`,
      };
      if (win) await dialog.showMessageBox(win, payload);
      else await dialog.showMessageBox(payload);
    } else if (state.status === "available" || state.status === "downloading") {
      const payload = {
        type: "info" as const,
        title: "Update Available",
        message: `Termina ${state.version} is available`,
        detail: "Downloading update in the background…",
      };
      if (win) await dialog.showMessageBox(win, payload);
      else await dialog.showMessageBox(payload);
    } else if (state.status === "ready") {
      const res = await dialog.showMessageBox(win ?? ({} as Electron.BrowserWindow), {
        type: "info",
        title: "Update Ready",
        message: `Termina ${state.version} is ready to install`,
        detail: "Restart Termina to apply the update.",
        buttons: ["Restart and Install", "Later"],
        defaultId: 0,
        cancelId: 1,
      });
      if (res.response === 0) {
        void this.installAppUpdate();
      }
    } else if (state.status === "error") {
      const payload = {
        type: "warning" as const,
        title: "Check for Updates",
        message: "Could not check for updates",
        detail: state.message,
      };
      if (win) await dialog.showMessageBox(win, payload);
      else await dialog.showMessageBox(payload);
    }
  }

  private async installAppUpdate(): Promise<{ ok: boolean; error?: string }> {
    const updater = this.appUpdater;
    if (!updater) return { ok: false, error: "No update is ready." };
    const current = updater.getState();
    if (current.status !== "ready") return updater.install();
    if (this.installingUpdate) return { ok: false, error: "The update is already installing." };
    this.installingUpdate = true;
    if (!(await this.confirmClose())) {
      this.installingUpdate = false;
      return { ok: false, error: "Update cancelled." };
    }
    // Finish app teardown before the installer quits the process. A
    // preventDefault on before-quit would stop macOS from installing.
    quitConfirmed = true;
    cleanupStarted = true;
    try {
      await this.dispose();
    } catch (err) {
      console.warn(`[main] dispose failed before update: ${(err as Error).message}`);
    }
    cleanupComplete = true;
    updater.quitAndInstall();
    return { ok: true };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.githubIntake.clear();
    for (const resolve of [...this.verifyWaiters.values()].flatMap((waiters) => [...waiters])) {
      resolve({ state: "cancelled", command: "", summary: "Termina is closing" });
    }
    this.verifyWaiters.clear();
    const cli = this.cliServer;
    this.cliServer = null;
    await cli?.close().catch((error: unknown) => {
      console.warn(`[main] cli control server teardown failed: ${(error as Error).message}`);
    });
    const companion = this.companionServer;
    this.companionServer = null;
    await companion?.stop().catch((error: unknown) => {
      console.warn(`[main] companion server teardown failed: ${(error as Error).message}`);
    });
    const preview = this.webPreview;
    this.webPreview = null;
    try {
      await preview?.dispose();
    } catch (error) {
      console.warn(`[main] web preview teardown failed: ${(error as Error).message}`);
    }
    this.attentionNotifier.dispose();
    this.attentionPopups.clear();
    this.contentSearchSeq.abortAll();
    this.fileSearchSeq.abortAll();
    await this.externalHooks?.server.close();
    this.externalHooks = null;
    this.sourceAdmissions.dispose();
    this.editorDraftSession.reset();
    if (this.loginHintTimer) {
      clearTimeout(this.loginHintTimer);
      this.loginHintTimer = null;
    }
    this.loginHintWatcher?.close();
    this.loginHintWatcher = null;
    if (this.initialRestorePromise) {
      await this.initialRestorePromise.catch(() => undefined);
    }
    await this.refreshShellDirectories();
    for (const project of this.projects.values()) {
      if (!this.projectIsSwitching(project.id)) this.saveTerminalRoster(project);
    }
    await this.runtime.drainRoster();
    // Shutdown is an intentional cancellation boundary: no queued bytes or
    // exit notifications may be delivered after the app has begun teardown.
    this.runtime.disposeEgress();
    this.appUpdater?.dispose();
    this.schedules.stop();
    await this.persistOpenProjects();
    await this.preferenceCommits;
    try {
      await this.editorDrafts.flush();
    } catch (error) {
      // A failed recovery copy must not strand PTYs, children or core workers.
      console.warn(`[main] recovery copies did not finish during shutdown: ${(error as Error).message}`);
    }
    await this.preferencesStore.flush();
    await this.drainVerifyJobs(null);
    this.tailer.stop();
    await this.drainSidecarQueues();
    this.runtime.clearSidecarQueues();
    await Promise.all(this.ackWrites);
    await Promise.all([...this.projects.values()].map((project) => project.mineCommit.catch(() => undefined)));
    await Promise.all([...this.projects.values()].map((project) => project.worldlines?.drainEvidence() ?? Promise.resolve()));
    // Finalization can enqueue a core session fork; settle those recording
    // tasks and the shared worker before worldline teardown removes any dirs.
    await this.drainRecordingTasks();
    await this.sessionRetention.drain();
    await Promise.all([...this.projects.values()].map((project) => project.worldlines?.drainSessionForks() ?? Promise.resolve()));
    // Worldline disposal clears completed runs and therefore may enqueue
    // retained session-bundle discards. Empty live-tab core bundles are
    // discarded from PTY exit. Keep the session worker alive until those
    // cleanup requests have drained; disposing it first would silently
    // retain every finalized branch and every unused empty session at
    // app shutdown.
    await Promise.all([...this.projects.values()].map((project) => project.worldlines?.dispose().catch(() => undefined) ?? Promise.resolve()));
    for (const inst of this.runtime.values()) {
      if (inst.captureTimer) {
        clearTimeout(inst.captureTimer);
        inst.captureTimer = null;
      }
    }
    // Headless subagents are separate processes: the PTY-exit cascade cannot
    // be relied on during shutdown (native exit delivery is best-effort
    // after forced termination), so terminate every live owner's runs
    // directly before killing the PTYs.
    for (const id of [...this.runtime.keys()]) {
      this.subagents.killOwner(id, "app shutdown");
    }
    for (const inst of this.runtime.values()) {
      inst.pty.killGroup("SIGTERM");
      inst.pty.kill();
    }
    await this.drainTerminals(null);
    await this.sessionFork.dispose();
    await this.evidenceHomes.dispose();
    for (const project of this.projects.values()) {
      project.worldlines = null;
      for (const ws of project.workspaces.values()) ws.watcher?.stop();
    }
    await Promise.all([...this.projects.values()].map((project) => project.storePromise?.catch(() => null) ?? Promise.resolve(null)));
    disposeWorldlineGitCore();
    for (const inst of this.runtime.values()) {
      for (const event of inst.timeline) {
        if (event.stateId) void this.releaseStateIfUnused(event.stateId, inst.id, event.seq, this.projectOfTerminal(inst.id));
      }
    }
    if (this.userEditsWriteTimer) {
      clearTimeout(this.userEditsWriteTimer);
      this.userEditsWriteTimer = null;
    }
    for (const pending of this.pendingPreflights.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingPreflights.clear();
    for (const waiter of this.flushWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, failed: ["app disposed"] });
    }
    this.flushWaiters.clear();
    for (const waiter of this.unsavedWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, cancelled: true });
    }
    this.unsavedWaiters.clear();
    this.projects.clear();
    this.runtime.clear();
    this.stopPaintWatchdog();
  }

  focusWindow(): void {
    if (!this.win || this.win.isDestroyed()) {
      void this.createWindow();
      return;
    }
    const reopened = this.runtime.reopenWindow(this.rendererWindowGeneration);
    // An e2e run must never pull focus off whatever the user is doing.
    if (E2E_HIDDEN_WINDOW) return;
    if (reopened) this.win.show();
    if (this.win && !this.win.isDestroyed()) {
      if (this.win.isMinimized()) this.win.restore();
      this.win.focus();
    }
  }

  reloadWindow(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    this.reloadPtyDocument(win, this.rendererWindowGeneration);
  }

  private startPaintWatchdog(): void {
    this.stopPaintWatchdog();
    let blankCount = 0;
    let healthy = false;
    let lastCheck = 0;
    this.paintWatchdog = setInterval(() => {
      const win = this.win;
      if (!win || win.isDestroyed() || win.isMinimized() || !win.isVisible()) return;
      const windowGeneration = this.rendererWindowGeneration;
      const rendererGeneration = this.rendererGeneration;
      const nonce = this.rendererDocumentNonce;
      if (!this.isCurrentPtyDocument(win, windowGeneration, rendererGeneration, nonce)) return;
      // A blank first paint is a startup problem. Check every 3 seconds
      // until the window paints content once. Then check every 15 seconds
      // to catch a stalled renderer.
      const cadence = healthy ? 15000 : 3000;
      const now = Date.now();
      if (now - lastCheck < cadence) return;
      lastCheck = now;
      void (async () => {
        if (!this.isCurrentPtyDocument(win, windowGeneration, rendererGeneration, nonce) || win.webContents.isDestroyed()) return;
        let img: Electron.NativeImage;
        try {
          img = await Promise.race([
            win.webContents.capturePage(),
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error("capture timeout")), 2500)),
          ]);
        } catch (err) {
          console.warn(`[main] paint watchdog: capture failed: ${(err as Error).message}`);
          return;
        }
        // capturePage is asynchronous; the window or document may have been
        // replaced while it was in flight. Never let that stale callback
        // update watchdog state or reload the replacement.
        if (!this.isCurrentPtyDocument(win, windowGeneration, rendererGeneration, nonce) || win.webContents.isDestroyed()) return;
        if (img.isEmpty()) {
          console.warn("[main] paint watchdog: capture returned an empty image");
          return;
        }
        // Native window fill before hydration is not a frozen compositor.
        if (!this.rendererReady) return;
        // Hardware-acceleration is off: capturePage often returns the
        // BrowserWindow backgroundColor as a solid bitmap. That is not a
        // blank renderer once pty:ready has fired.
        const solid = nativeImageSolidHex(img);
        if (solid && cssHexEquals(solid, win.getBackgroundColor())) {
          blankCount = 0;
          healthy = true;
          this.stopPaintWatchdog();
          return;
        }
        if (nativeImageLooksUnpainted(img)) {
          blankCount++;
          if (blankCount >= 4) {
            console.warn("[main] paint watchdog: window not painting — reloading");
            this.reloadPtyDocument(win, windowGeneration);
            blankCount = 0;
          }
        } else {
          blankCount = 0;
          healthy = true;
          this.stopPaintWatchdog();
        }
      })();
    }, 3000);
  }

  private stopPaintWatchdog(): void {
    if (this.paintWatchdog) {
      clearInterval(this.paintWatchdog);
      this.paintWatchdog = null;
    }
  }
}

const appState = new TerminaApp();

app.disableHardwareAcceleration();

// An explicit user-data dir must also move the single-instance lock. A
// dev or test instance then runs beside the installed app.
const userDataOverride = process.env.TERMINA_USER_DATA_DIR;
if (userDataOverride) {
  try {
    mkdirSync(userDataOverride, { recursive: true });
    app.setPath("userData", userDataOverride);
  } catch (err) {
    // Keep the default user data: a broken override must not kill startup.
    console.error(`[termina] ignoring TERMINA_USER_DATA_DIR: ${(err as Error).message}`);
  }
}

app.on("child-process-gone", (_e, details) => {
  if (details.type === "GPU") {
    console.warn(`[main] GPU process gone (${details.reason}) — reloading window`);
    appState.reloadWindow();
  }
});

let pendingOpenPath: string | null = null;
let pendingOpenPromise: Promise<void> | null = null;

app.on("open-file", (event, filePath) => {
  event.preventDefault();
  const resolveOpen = (async () => {
    try {
      const fileStat = await stat(filePath);
      const target = fileStat.isFile() ? dirname(filePath) : filePath;
      const targetStat = target === filePath ? fileStat : await stat(target);
      if (!targetStat.isDirectory()) return;
      if (app.isReady()) {
        appState.focusWindow();
        void appState.openProjectAt(target);
      } else {
        pendingOpenPath = target;
      }
    } catch {
      // Ignore unresolvable paths
    }
  })();
  if (!app.isReady()) pendingOpenPromise = resolveOpen;
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv, workingDirectory) => {
    appState.focusWindow();
    const targetCwd = appState.parseTargetCwdFromArgv(argv, workingDirectory);
    if (targetCwd) {
      void appState.openProjectAt(targetCwd);
    }
  });
  // Boot the app when Electron is ready. Without this line the window
  // never opens: every handler above only reacts to events.
  app.whenReady().then(() => void appState.start().catch((err) => console.error("[main] fatal startup error:", err)));
}

app.on("window-all-closed", () => {
  // Closing the final viewer never disposes TerminalRuntime. Explicit quit does.
});

app.on("activate", () => {
  // A window hidden by a draining close still counts; focusWindow reopens it.
  appState.focusWindow();
});

app.on("before-quit", (event) => {
  if (cleanupComplete) return;
  event.preventDefault();
  if (cleanupStarted) {
    // The first Command+Q is still confirming. Order the window front so
    // its sheet is visible instead of swallowing this attempt.
    if (!quitConfirmed) appState.revealWindowForSheet();
    return;
  }
  // Fixture shutdown skips interaction, not native-resource disposal.
  if (quitConfirmed || process.env.NODE_ENV === "test") {
    cleanupStarted = true;
    void appState
      .dispose()
      .catch((err) => {
        console.warn(`[main] dispose failed during quit: ${(err as Error).message}`);
      })
      .then(() => {
        cleanupComplete = true;
        app.quit();
      });
    return;
  }
  cleanupStarted = true;
  appState.revealWindowForSheet();
  void appState
    .confirmClose()
    .catch(() => false)
    .then((ok) => {
      cleanupStarted = false;
      if (!ok) return;
      quitConfirmed = true;
      app.quit();
    });
});

const handleTerminationSignal = (signal: string) => {
  if (cleanupStarted) return;
  cleanupStarted = true;
  console.log(`[main] received ${signal}, initiating cleanup...`);
  void appState
    .dispose()
    .catch((err) => {
      console.warn(`[main] dispose failed on ${signal}: ${(err as Error).message}`);
    })
    .finally(() => {
      process.exit(0);
    });
};

process.on("SIGINT", () => handleTerminationSignal("SIGINT"));
process.on("SIGTERM", () => handleTerminationSignal("SIGTERM"));

process.on("unhandledRejection", (reason) => {
  console.warn("[main] unhandled rejection:", reason);
});
process.on("uncaughtException", (error) => {
  console.error("[main] uncaught exception:", error);
});
