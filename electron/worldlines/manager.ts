/**
 * Worldline comparison lifecycle owner (`electron/worldlines/`).
 * Owns comparisons, candidates, runs, evidence orchestration, and promotion
 * dispatch; the candidate launch/reopen handshake lives in candidate-launch.ts;
 * durability primitives live in the sibling modules.
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat as lstatPath, readFile, realpath, stat } from "node:fs/promises";
import { diskFs } from "../disk-fs.js";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { buildSandboxProfile, candidateSandboxLaunch, sandboxScratchDirs, type SandboxPaths } from "../sandbox.js";
import {
  SnapshotStore,
  boundPromotionCloneTree,
  boundPromotionCopyTree,
  boundPromotionCreateDirectory,
  boundPromotionInstallDirectory,
  boundPromotionOpenDirectory,
  boundPromotionPrepareDirectory,
  boundPromotionRemoveTree,
  boundPromotionTransition,
  boundPromotionUnlinkRuntime,
  boundPromotionWriteFile,
  captureRootInRepo,
  gitCheckIgnored,
  gitCommitFile,
  gitCommonDir,
  gitHead,
  gitIgnoredFiles,
  gitTopLevel,
  gitWorkingChanges,
  platformHasCopyOnWrite,
  type BoundPromotionExpectedLeaf,
  type PromotionFsIdentity,
} from "../worldline-git.js";
import { type ExportPatchFile, MAX_EXPORT_FILES } from "./export.js";
import { changedFiles, isSafeRelativePath } from "./candidate-files.js";
import type { CommitDiffFile } from "../commit-message.js";
import { exportCandidateRun } from "./export-candidate.js";
import { createIndependentSession, type IndependentSessionOptions, loadIndependentSessions, restoreIndependentSession } from "./independent-session.js";
import { CandidateLaunch } from "./candidate-launch.js";
import { admitWorldlineForkSource } from "./bootstrap.js";
import { RunRegistry } from "./run-registry.js";
import { EvidenceEngine, dependencyDiff, mineChangeReason, rankProfiles, type EvidenceDeps } from "../evidence.js";
import type {
  CoreSessionForkOpts,
  CoreSessionForkResult,
  ReadPromptOpts,
  ReadPromptResult,
  SessionForkCallOptions,
} from "../session-fork.js";
import type {
  CandidateRecoverySummary,
  ChallengeProfile,
  DependencyChange,
  EvidenceRecord,
  EvidenceSummary,
  RunSummary,
  TimelineEvent,
  WorldlineChangedFile,
  WorldlineDetails,
  WorldlineState,
  WorldlineSummary,
} from "../../shared/types.js";
import {
  coreSessionFile,
  parseSessionBundlePath,
  sessionBundleBytes,
  sessionBundleHasContent,
} from "../../agent-core/session.js";
import { MAX_MCP_JSON_BYTES } from "../../agent-core/mcp.js";
import { thinkingStartupArgs } from "../../shared/terminal-control.js";
import { isErrno } from "../../shared/guards.js";
import {
  describePromptPayloadFailure,
  readPromptPayloadResult,
  type PromptPayload,
} from "../prompt-payload.js";
import {
  UncertainComparisonAdmissionOwner,
  boundedWorldlineEntries,
  releaseUncertainComparisonAdmissionOwner,
  uncertainComparisonAdmissionOwnerFor,
} from "./uncertain-comparison.js";
import { comparisonManifestFor, parseComparisonManifest } from "./comparison-manifest.js";
import {
  PromotionJournalAdmissionOwner,
  createPromotionOperationBudget,
  measurePromotionTreeBytes,
  promotionJournalAdmissionOwnerFor,
  releasePromotionJournalAdmissionOwner,
  reservePromotionOperationBytes,
} from "./promotion-journal.js";
import {
  boundPromotionExpectedLeaf,
  copyBoundBeforeImage,
  copyBoundPrivateFile,
  createPromotionArtifactManifest,
  createSnapshotTemplateDirectory,
  ensureBoundChildDirectory,
  ensureBoundDirectory,
  ensureBoundRelativeDirectory,
  isMaterializedPromotionState,
  isRestorablePromotionState,
  materializePromotionDirectoryPlan,
  probePromotionDirectory,
  promotionDestination,
  promotionDestinationComponents,
  promotionParentIdentity,
  promotionSourceComponents,
  promotionStateHash,
  promotionStatesEqual,
  readComparisonManifestBound,
  readPromotionEntry,
  refreshComparisonBindings,
  rollbackPromotion,
  sha256Hex,
  withPromotionTransaction,
  writeComparisonManifestBound,
  writeComparisonMarkerBound,
  writePromotionJournal,
} from "./promotion-recovery.js";
import {
  promotionIdentityOf,
  refreshBoundPromotionDirectory,
} from "./bindings.js";
import {
  isComparisonDirectoryCollision,
  isInside,
  requireStorageSeq,
} from "./guards.js";
import {
  type BoundPromotionDirectory,
  type CandidateLaunchAttempt,
  type CandidateReadyEvent,
  type CandidateState,
  type ComparisonManifest,
  type ComparisonState,
  type EvidenceAttempt,
  type PromoteSeed,
  type PromotionDirectoryPlan,
  type PromotionEntryState,
  type PromotionJournalAdmissionResult,
  type PromotionJournalBinding,
  type PromotionJournalPath,
  type RunRecord,
  type TrackedSessionFork,
  type UncertainComparisonAdmissionLease,
} from "./types.js";
import {
  MARKER,
  MAX_CANDIDATE_BYTES,
  MAX_IGNORED_BYTES,
  MAX_IGNORED_FILES,
  MAX_AGENT_RESOURCE_BYTES,
  MAX_PROMPT_BYTES,
  MAX_STALE_SWEEP_BYTES,
  MAX_TEMPLATE_BYTES,
  MAX_UNCERTAIN_COMPARISON_ROOT_ENTRIES,
  MAX_UNCERTAIN_SCAN_WORK_BYTES,
  MAX_WORLDLINE_FILE_BYTES,
  PROMOTION_JOURNAL_CHECKPOINT_PATHS,
  COW_RUNTIME_ALLOWLIST,
  MAX_MONOREPO_RUNTIME_DIRS,
  MAX_MONOREPO_SCAN_DEPTH,
  MONOREPO_RUNTIME_DIR,
  RUNTIME_ALLOWLIST,
} from "./limits.js";
/** Core is the only engine. A missing engine fails closed as non-core. */
function isCoreRun(run: { engine?: "core" }): boolean {
  return run.engine === "core";
}

const CHALLENGE_CONSTRAINTS: Record<ChallengeProfile, string> = {
  "fewer-dependencies": "Do not add dependencies. Prefer existing dependencies and platform APIs.",
  "preserve-api": "Preserve existing public APIs and externally visible behavior unless the task explicitly requires a change.",
  "simpler-implementation": "Prefer the smallest implementation: minimize touched files, changed lines, and new abstractions.",
  "performance-first": "Prioritize runtime performance and validate performance-sensitive choices with the existing benchmark when available.",
};

function challengedPrompt(text: string, profile: ChallengeProfile): string {
  return `${text}\n\nChallenge constraint (${profile}): ${CHALLENGE_CONSTRAINTS[profile]}`;
}

const EMPTY_PROMPT_PAYLOAD: PromptPayload = { text: "", images: [], context: "" };

type PromptPayloadLookup =
  | { kind: "absent" }
  | { kind: "ok"; payload: PromptPayload }
  | { kind: "unreadable"; error: string };

type ComparisonConstruction = {
  sourceRunId: string | null;
  sourceSessionFile?: string;
  sourceGitDir: string;
  baseStateId: string | null;
  model: string | null;
  thinkingLevel: string | null;
  expectedCandidates: 1 | 2;
  candidates: ReadonlyArray<{ label: "A" | "B"; role: CandidateState["role"] }>;
  admissionLease?: UncertainComparisonAdmissionLease | null;
};

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface WorldlineDeps {
  worldsRoot: string;
  /** Main coordinates one startup recovery for the shared worlds root. */
  recoverStaleComparisons(sweep: () => Promise<void>): Promise<void>;
  primaryRoot: string;
  primaryRootIdentity: PromotionFsIdentity;
  realHome: string;
  userData: string;
  primaryEventsDir: string;
  agentCorePath: string;
  electronExecPath: string;
  /** Candidate-only allowlisted environment, scoped to one model provider. */
  candidateEnv(provider: string | null): Record<string, string | undefined>;
  showThinking(): boolean;
  getStore(root?: string): Promise<SnapshotStore | null>;
  /** Read-only load paths for the sandboxed core (agent-core copy + electron + node). */
  appReadPaths(): string[];
  forkCoreSession(opts: CoreSessionForkOpts, callOptions?: SessionForkCallOptions): Promise<CoreSessionForkResult>;
  /** Build an export patch off the main thread (pure CPU over gathered contents). */
  buildExportPatch(files: ExportPatchFile[]): Promise<string>;
  /** Read one prompt payload file off the main thread (issue #60). */
  readPromptPayload(opts: ReadPromptOpts): Promise<ReadPromptResult>;
  /** Discard a proven durable core session bundle through the retention owner. */
  discardCoreSession(runId: string): Promise<{ ok: boolean; error?: string }>;
  createCandidate(opts: {
    root: string;
    workspaceId: string;
    engine?: "core";
    launch: { cmd: string; args: string[]; env: Record<string, string | undefined> };
    /** Install candidate routing before the PTY is allowed to spawn. */
    beforeSpawn?: (terminalId: string) => void;
    spawnGuard?: () => void;
    /** Cancel the spawn/read lifecycle when comparison teardown wins. */
    signal?: AbortSignal;
  }): Promise<{ terminalId: string; pid: number }>;
  /** Close one exact candidate terminal after a failed startup handshake. */
  terminateCandidate?(terminalId: string): void;
  createCandidateWorkspace(root: string, baseStateId: string | null, comparisonId: string): string;
  onUpdate(summary: WorldlineSummary): void;
  onCandidateState(root: string, stateId: string | null): void | Promise<void>;
  onRemoved(comparisonId: string): void;
  /** The fork preflight (WORLDLINES §4): repo, platform, disk. */
  preflight(): Promise<{ ok: boolean; reasons: string[] }>;
  /** The trust-sensitive resource hashes of the project + agent dir. */
  trustHashes(): Promise<Record<string, string>>;
  /** Capture a candidate head off the main thread. */
  captureHead(root: string, gitDir: string, parent: string | null): Promise<{ commit: string; tree: string }>;
  /** Capture the current primary state (details conflict status). */
  capturePrimary(): Promise<string | null>;
  restorePrimaryLineage(parentStateId: string): Promise<void>;
  /** Release a temporary state reference after a comparison operation. */
  releaseState(stateId: string): Promise<void>;
  terminalBusy(terminalId: string): boolean;
  /** True when the candidate PTY is still in the runtime map, including a closing one. */
  terminalLive(terminalId: string): boolean;
  terminalVerifying(terminalId: string): boolean;
  workspaceAt(root: string): Promise<{ id: string; generation: number; lastStateCommit: string | null } | null>;
  acquireWriteLease(workspaceId: string, requester: string, timeoutMs: number): Promise<{ ok: boolean; error?: string; generation?: number }>;
  releaseWriteLease(workspaceId: string, requester: string): void;
  flushDirtyModels(requester: string, workspaceId: string, timeoutMs?: number): Promise<{ ok: boolean }>;
  canonicalPath(absPath: string): Promise<string>;
  mineFiles(): ReadonlySet<string>;
  drainMineUpdates(): Promise<void>;
  /** Remove one recorded prompt payload through the app-owned events binding. */
  removePromptPayload?(eventsDir: string, fileName: string): Promise<void>;
  runSandboxedEvidence(
    cand: { root: string; profilePath: string; homeDir: string; tmpDir: string; profileBinding?: BoundPromotionDirectory; profileLeaf?: BoundPromotionExpectedLeaf },
    command: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ code: number; stdout: string; timedOut: boolean }>;
  sourceFilesOf(root: string): Promise<Array<{ relPath: string; content: string }>>;
  createEvidenceHome(): Promise<string>;
  /** Remove an evidence home only when its creation binding still matches. */
  removeEvidenceHome(path: string): Promise<boolean>;
  detectTestFromState(store: SnapshotStore, stateId: string): Promise<{ command: string; args: string[]; label: string } | null>;
  benchmarkConfigFrom(store: SnapshotStore, stateId: string): Promise<{
    command: string[];
    unit: string;
    direction: "lower" | "higher";
    samples: number;
    thresholdPct: number;
  } | null>;
  onEvidenceUpdate(summary: EvidenceSummary): void;
  onPromotionApply(relPaths: string[] | null): void;
  primarySessionDir(cwd: string): Promise<BoundPromotionDirectory>;
  installPromoted(seed: PromoteSeed): Promise<{ terminalId: string }>;
}

const EVIDENCE_QUEUE_HIGH_WATER = 64;

/** Worldline bootstrap failed, so a saved session's migration state is unknown. */
export class WorldlinesUnavailableError extends Error {
  constructor(cause: Error) {
    super(`worldlines are unavailable: ${cause.message}`);
    this.name = "WorldlinesUnavailableError";
    this.cause = cause;
  }
}


export class WorldlineManager {
  private comparisons = new Map<string, ComparisonState>();
  private seq = 0;
  private ready: Promise<void>;
  private worldsRootBinding: BoundPromotionDirectory | null = null;
  private primaryRootBinding: BoundPromotionDirectory | null = null;
  private sessionForks = new Set<TrackedSessionFork>();
  private sessionForkClosing = false;
  /**
   * Serializes uncertain-comparison admission through the complete creator
   * transaction. A plain async scan is not enough: two callers can both pass
   * the scan, then materialize their trees concurrently. The gate remains
   * closed until the caller has either published a live comparison or its
   * teardown has finished, so committed evidence and the reservation cannot
   * be observed as two independent transactions.
   */
  /** One root-scoped owner shared by every manager/process using worldsRoot. */
  private uncertainAdmissionOwner: UncertainComparisonAdmissionOwner | null = null;
  /** One root-scoped owner for promotion journal count/byte admission. */
  private promotionAdmissionOwner: PromotionJournalAdmissionOwner | null = null;
  private releaseUncertainAdmissionParticipant: (() => void) | null = null;
  private releasePromotionAdmissionParticipant: (() => void) | null = null;
  private closingComparisons = new Set<string>();
  private launch: CandidateLaunch;
  /** Source comparison ids with a challenge launch in flight. */
  private challengeInFlight = new Set<string>();
  private evidenceByComparison = new Map<string, EvidenceSummary>();
  private evidenceQueue: Promise<unknown> = Promise.resolve();
  private evidenceQueueDepth = 0;
  /** Every queued/running evidence operation is owned by its comparison. */
  private evidenceAttempts = new Map<string, EvidenceAttempt>();
  private runs: RunRegistry;
  private readyError: Error | null = null;

  constructor(private deps: WorldlineDeps) {
    this.launch = new CandidateLaunch({
      comparisons: this.comparisons,
      closingComparisons: this.closingComparisons,
      comparisonIsLive: (cmp) => this.comparisonIsLive(cmp),
      ensureComparisonLive: (cmp) => this.ensureComparisonLive(cmp),
      pushUpdate: (cmp, cand) => this.pushUpdate(cmp, cand),
      updateManifest: (cmp, cand, attempt) => this.updateManifest(cmp, cand, attempt),
      candidateLaunch: (cmp, cand) => this.candidateLaunch(cmp, cand),
      writeControl: (cand, control) => this.writeControl(cand, control),
      teardown: (comparisonId, state, error) => this.teardown(comparisonId, state, error),
      createCandidate: (opts) => this.deps.createCandidate(opts),
      createCandidateWorkspace: (root, baseStateId, comparisonId) =>
        this.deps.createCandidateWorkspace(root, baseStateId, comparisonId),
      terminateCandidate: (terminalId) => this.deps.terminateCandidate?.(terminalId),
      terminalLive: (terminalId) => this.deps.terminalLive(terminalId),
    });
    this.runs = new RunRegistry({
      releaseState: (stateId) => this.deps.releaseState(stateId),
      removePromptPayload: this.deps.removePromptPayload
        ? (eventsDir, fileName) => this.deps.removePromptPayload!(eventsDir, fileName)
        : undefined,
      discardCoreSession: (runId) => this.deps.discardCoreSession(runId),
      isCoreRun,
    });
    this.ready = (async () => {
      // Establish app roots from descriptor-bound parent proofs. A
      // pathname-only mkdir/open could turn an ancestor replacement into the
      // first trust anchor for promotion state.
      const worldsRootBinding = await ensureBoundDirectory(this.deps.worldsRoot, "worlds root");
      this.worldsRootBinding = worldsRootBinding;
      this.uncertainAdmissionOwner = uncertainComparisonAdmissionOwnerFor(worldsRootBinding);
      this.promotionAdmissionOwner = promotionJournalAdmissionOwnerFor(worldsRootBinding);
      this.releaseUncertainAdmissionParticipant = this.uncertainAdmissionOwner.register(() => this.safeUncertainComparisonIds());
      this.releasePromotionAdmissionParticipant = this.promotionAdmissionOwner.register();
      this.primaryRootBinding = await ensureBoundDirectory(
        this.deps.primaryRoot,
        "primary root",
        worldsRootBinding,
        { initialIdentity: this.deps.primaryRootIdentity },
      );
      await this.deps.recoverStaleComparisons(() => this.sweepStale());
      const recovery = await loadIndependentSessions(worldsRootBinding, this.deps.primaryRoot);
      this.recoveryUnproven = recovery.unproven;
      const latest = recovery.sessions.filter((s) => s.manifest.status === "complete")
        .sort((a, b) => b.manifest.createdAt - a.manifest.createdAt)[0]?.manifest.session;
      if (latest) await this.deps.restorePrimaryLineage(latest.primaryStateId ?? latest.baseStateId);
      for (const saved of recovery.sessions) {
        this.rehydrateUncertainComparison(saved.manifest, saved.binding.path);
        const cmp = this.comparisons.get(saved.manifest.id)!;
        cmp.rootBinding = saved.binding;
        cmp.rootIdentity = promotionIdentityOf(saved.binding);
        await restoreIndependentSession(cmp, saved.manifest, saved.binding, this.deps);
      }
    })().catch((error: unknown) => {
      this.recoveryUnproven = true;
      this.readyError = error instanceof Error ? error : new Error(String(error));
      this.releaseAdmissionOwnership();
      throw this.readyError;
    });
    // Every manager observes readiness even when no later operation awaits it.
    // Public reads use readyError to fail closed after bootstrap fails.
    void this.ready.catch(() => undefined);
  }

  private releaseAdmissionOwnership(): void {
    this.releaseUncertainAdmissionParticipant?.();
    this.releaseUncertainAdmissionParticipant = null;
    this.releasePromotionAdmissionParticipant?.();
    this.releasePromotionAdmissionParticipant = null;
    if (this.uncertainAdmissionOwner) releaseUncertainComparisonAdmissionOwner(this.uncertainAdmissionOwner);
    if (this.promotionAdmissionOwner) releasePromotionJournalAdmissionOwner(this.promotionAdmissionOwner);
    this.uncertainAdmissionOwner = null;
    this.promotionAdmissionOwner = null;
  }

  /** Track worker-backed session operations so teardown cannot race a write. */
  private trackSessionFork<T>(comparisonId: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.sessionForkClosing || this.closingComparisons.has(comparisonId)) {
      return Promise.reject(new Error(this.sessionForkClosing ? "worldline manager disposed" : "comparison is closing"));
    }
    const controller = new AbortController();
    let task: Promise<T>;
    try {
      task = operation(controller.signal);
    } catch (error) {
      return Promise.reject(error);
    }
    const tracked: TrackedSessionFork = { comparisonId, controller, promise: task };
    this.sessionForks.add(tracked);
    void task.then(
      () => this.sessionForks.delete(tracked),
      () => this.sessionForks.delete(tracked),
    );
    return task;
  }

  /** Drain tracked session forks before removing owned directories. */
  async drainSessionForks(comparisonId?: string): Promise<void> {
    while (true) {
      const pending = [...this.sessionForks].filter((fork) => comparisonId === undefined || fork.comparisonId === comparisonId);
      if (pending.length === 0) return;
      await Promise.all(pending.map((fork) => fork.promise.catch(() => undefined)));
    }
  }

  private async cancelSessionForks(comparisonId: string): Promise<void> {
    for (const fork of this.sessionForks) {
      if (fork.comparisonId === comparisonId) fork.controller.abort();
    }
    await this.drainSessionForks(comparisonId);
  }

  private comparisonIsLive(cmp: ComparisonState): boolean {
    return !this.sessionForkClosing && this.comparisons.get(cmp.id) === cmp && cmp.phase !== "error" && !this.closingComparisons.has(cmp.id);
  }

  private ensureComparisonLive(cmp: ComparisonState): void {
    if (!this.comparisonIsLive(cmp)) throw new Error("comparison is no longer live");
  }

  private forkCoreSession(cmp: ComparisonState, opts: CoreSessionForkOpts): Promise<CoreSessionForkResult> {
    return this.trackSessionFork(cmp.id, async (signal) => {
      const result = await this.deps.forkCoreSession(opts, { signal });
      if (!result.ok) {
        // Record before the tracked promise resolves. Teardown can therefore
        // recompute retention even if the caller's continuation is delayed.
        await this.recordUncertainSession(cmp, result.sessionFile, result.error);
        return result;
      }
      this.ensureComparisonLive(cmp);
      return result;
    });
  }

  // ------------------------------------------------------------ listing ----

  list(): WorldlineSummary[] {
    if (this.readyError) return [];
    const out: WorldlineSummary[] = [];
    for (const cmp of this.comparisons.values()) {
      for (const cand of cmp.candidates.values()) {
        out.push(this.summaryOf(cmp, cand));
      }
    }
    return out;
  }

  /** Terminal-less retained failures only; closed admission never permits reopening. */
  recoverySummaries(): CandidateRecoverySummary[] {
    if (this.readyError) return [];
    const out: CandidateRecoverySummary[] = [];
    for (const cmp of this.comparisons.values()) {
      if (cmp.phase === "creating") continue;
      const live = this.comparisonIsLive(cmp);
      for (const cand of cmp.candidates.values()) {
        if (cand.state !== "error" || cand.terminalId !== null || cand.pid !== null || cand.startupAttemptId) continue;
        if (live && !cand.sessionFile) continue;
        out.push({
          comparisonId: cmp.id,
          label: cand.label,
          root: cand.dir,
          version: cand.version,
          error: cand.error,
          recovery: live ? "open" : "discard",
        });
      }
    }
    return out;
  }

  /** Hydrate the renderer with candidate summaries and current evidence. */
  listWithEvidence(): WorldlineSummary[] {
    const out = this.list();
    const attached = new Set<string>();
    for (const summary of out) {
      if (attached.has(summary.comparisonId)) continue;
      const evidence = this.evidenceByComparison.get(summary.comparisonId);
      if (evidence) summary.evidence = evidence;
      attached.add(summary.comparisonId);
    }
    return out;
  }

  /** Add the run to the project catalog. */
  recordRun(run: RunRecord): void {
    this.runs.record(run, this.pinnedRunIds());
  }

  runOf(runId: string | null): RunRecord | null {
    return runId === null ? null : this.runs.of(runId);
  }

  runSummaries(terminalId?: string): RunSummary[] {
    return this.runs.summaries(terminalId);
  }

  runCovering(terminalId: string, ts: number): RunRecord | null {
    return this.runs.covering(terminalId, ts);
  }

  holdsRunState(stateId: string): boolean {
    return this.runs.holdsState(stateId);
  }

  promptPayloadsOf(terminalId: string): Set<string> {
    return this.runs.promptPayloadsOf(terminalId);
  }

  /** Run ids that a live comparison still needs (promote, evidence, nested fork). */
  private pinnedRunIds(): Set<string> {
    const pinned = new Set<string>();
    for (const cmp of this.comparisons.values()) {
      if (cmp.sourceRunId) pinned.add(cmp.sourceRunId);
    }
    return pinned;
  }

  /** IDs of live uncertainty-free comparisons excluded from retained usage. */
  private safeUncertainComparisonIds(): ReadonlySet<string> {
    const safe = new Set<string>();
    for (const cmp of this.comparisons.values()) {
      if (
        cmp.phase !== "error"
        && !this.closingComparisons.has(cmp.id)
        && !cmp.manifestWriteFailed
        && cmp.uncertainSessionArtifacts.length === 0
      ) safe.add(cmp.id);
    }
    return safe;
  }

  /**
  * Reserve one uncertain-comparison slot and a durable session byte envelope.
  * The root-scoped owner holds its in-process queue and cross-process lock
  * through publish or rollback. The resulting comparison is then measured as
  * committed evidence on the next admission. This is the one owner for
  * fork-run, challenge, and fork-point admission.
  */
  private async acquireUncertainComparisonAdmission(): Promise<{ ok: true; lease: UncertainComparisonAdmissionLease } | { ok: false; error: string }> {
    const owner = this.uncertainAdmissionOwner;
    if (!owner) return { ok: false, error: "worldline roots are not bound yet" };
    const admission = await owner.acquire(() => this.sessionForkClosing);
    if (!admission.ok) return admission;
    return admission;
  }

  /** Reserve one promotion journal envelope before creating its journal root. */
  private async acquirePromotionJournalAdmission(): Promise<PromotionJournalAdmissionResult> {
    const owner = this.promotionAdmissionOwner;
    if (!owner) return { ok: false, error: "worldline roots are not bound yet" };
    try {
      return await owner.acquire();
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private boundWorldsRootPath(): string {
    if (!this.worldsRootBinding) throw new Error("worlds root is not bound");
    return this.worldsRootBinding.path;
  }

  /** Allocate a comparison directory atomically below the bound worlds root. */
  private async allocateComparisonDirectory(): Promise<{ id: string; dir: string; identity: PromotionFsIdentity }> {
    const root = this.worldsRootBinding;
    if (!root) throw new Error("worlds root is not bound");
    while (this.seq < Number.MAX_SAFE_INTEGER) {
      const id = `cmp-${++this.seq}`;
      try {
        const identity = await boundPromotionCreateDirectory({
          root: root.path,
          rootIdentity: promotionIdentityOf(root),
          components: [id],
          parentIdentity: promotionIdentityOf(root),
          requireMissing: true,
        });
        return { id, dir: join(root.path, id), identity };
      } catch (error) {
        // A persisted comparison may occupy this sequence after restart, or
        // another manager may have claimed it under the shared admission
        // lease. Collision is Node EEXIST or an already-present sibling leaf
        // — never a core error-string sniff (Refs #269).
        if (isComparisonDirectoryCollision(error)) continue;
        try {
          if ((await lstatPath(join(root.path, id))).isDirectory()) continue;
        } catch {
          /* Leaf is absent; the create failure is not a collision. */
        }
        throw error;
      }
    }
    throw new Error("comparison id allocation exhausted");
  }

  /** Drain native durable core-bundle reclamation before app shutdown. */
  private async drainRetainedSessionDiscards(): Promise<void> {
    await this.runs.drainDiscards();
  }

  private clearRuns(): void {
    this.runs.clear();
  }

  private summaryOf(cmp: ComparisonState, cand: CandidateState): WorldlineSummary {
    return {
      id: `${cmp.id}-${cand.label.toLowerCase()}`,
      comparisonId: cmp.id,
      label: cand.label,
      role: cand.role,
      comparisonBaseStateId: cand.comparisonBaseStateId,
      promotionBaseStateId: cand.promotionBaseStateId,
      headStateId: cand.headStateId,
      sourceRunId: cmp.sourceRunId,
      terminalId: cand.terminalId,
      version: cand.version,
      state: cand.state,
      error: cand.error,
      root: cand.dir,
      sessionFile: cand.sessionFile,
      model: cmp.model,
      thinkingLevel: cmp.thinkingLevel,
      createdAt: cmp.createdAt,
    };
  }

  /** The candidate events dir of a terminal, or null. */
  eventsDirOf(terminalId: string): string | null {
    const hit = this.launch.terminalToComparison.get(terminalId);
    if (!hit) return null;
    return this.comparisons.get(hit.comparisonId)?.candidates.get(hit.label)?.eventsDir ?? null;
  }

  /** Native provenance for one candidate events directory, if it is live. */
  eventsBindingOf(terminalId: string): BoundPromotionDirectory | null {
    const hit = this.launch.terminalToComparison.get(terminalId);
    const binding = hit
      ? this.comparisons.get(hit.comparisonId)?.candidates.get(hit.label)?.eventsBinding
      : undefined;
    return binding ? { path: binding.path, dev: binding.dev, ino: binding.ino } : null;
  }

  /** Update the latest captured state of a candidate. */
  async updateHeadState(terminalId: string, stateId: string): Promise<void> {
    const hit = this.launch.terminalToComparison.get(terminalId);
    if (hit) await this.setCandidateHead(hit.comparisonId, hit.label, stateId);
  }

  /** Record a captured candidate state from an on-demand operation. */
  setCandidateHead(comparisonId: string, label: "A" | "B", stateId: string): Promise<void> {
    const cmp = this.comparisons.get(comparisonId);
    const cand = cmp?.candidates.get(label);
    if (!cmp || !cand) return this.deps.releaseState(stateId);
    const inactive = (): boolean => this.comparisons.get(comparisonId)?.candidates.get(label) !== cand || cmp.phase === "error";
    if (inactive()) return this.deps.releaseState(stateId);
    const commit = cand.headCommit.catch(() => undefined).then(async () => {
      if (inactive() || cand.headStateId === stateId) {
        await this.deps.releaseState(stateId);
        return;
      }
      const previousStateId = cand.headStateId;
      try {
        await this.deps.onCandidateState(cand.dir, stateId);
      } catch (err) {
        await this.deps.releaseState(stateId);
        throw err;
      }
      if (inactive()) {
        await this.deps.releaseState(stateId);
        return;
      }
      cand.headStateId = stateId;
      if (previousStateId) void this.deps.releaseState(previousStateId);
      cand.version++;
      this.pushUpdate(cmp, cand);
    });
    cand.headCommit = commit;
    return commit;
  }

  /**
   * Return the candidate version and head state used to validate evidence.
   */
  evidenceVersion(comparisonId: string, label: "A" | "B"): { version: number; headStateId: string | null } | null {
    const cand = this.comparisons.get(comparisonId)?.candidates.get(label);
    return cand ? { version: cand.version, headStateId: cand.headStateId } : null;
  }

  /**
   * Challenge an existing candidate (WORLDLINES §6.9): the candidate is
   * snapshotted as the new reference A; the challenger B starts from the
   * recorded comparison base and the pre-task session anchor with the
   * original task. The root promotion base stays unchanged.
   */
  async challengeFromCandidate(comparisonId: string, label: "A" | "B", profile: ChallengeProfile): Promise<{ ok: boolean; comparisonId?: string; error?: string }> {
    await this.ready;
    const cmp = this.comparisons.get(comparisonId);
    const cand = cmp?.candidates.get(label);
    if (!cmp || !cand) return { ok: false, error: "candidate not found" };
    if (cmp.phase !== "running" && cmp.phase !== "creating") {
      return { ok: false, error: "this comparison is no longer live" };
    }
    if (this.challengeInFlight.has(comparisonId)) return { ok: false, error: "a challenge is already launching" };
    if (!cand.sessionFile) return { ok: false, error: "the candidate has no session" };
    if (cand.state === "running" || cand.state === "creating" || cand.state === "promoting") {
      return { ok: false, error: "wait for the candidate to settle before Challenge" };
    }
    const store = await this.deps.getStore();
    if (!store) return { ok: false, error: "recording is not available" };
    if (!cmp.baseStateId) return { ok: false, error: "the comparison base is missing" };
    const run = this.runOf(cmp.sourceRunId);
    if (!run?.promptPayloadFile) {
      return { ok: false, error: "the run has no captured task or pre-task anchor" };
    }
    const payloadRead = await this.readPromptPayload(run);
    if (payloadRead.kind !== "ok") {
      return {
        ok: false,
        error: payloadRead.kind === "absent"
          ? "the run has no captured task or pre-task anchor"
          : payloadRead.error,
      };
    }
    const payload = payloadRead.payload;
    if (cmp.engine !== "core") return { ok: false, error: "core is the only engine" };
    const uncertaintyAdmission = await this.acquireUncertainComparisonAdmission();
    if (!uncertaintyAdmission.ok) return { ok: false, error: uncertaintyAdmission.error };
    const admissionLease = uncertaintyAdmission.lease;
    // Inside the admission gate: the owner serializes creators, so this sees
    // every materialized rival. This comparison is replaced by the challenge
    // pair, so its live candidates free their budget slots.
    if (this.liveWorldlineCount() - cmp.candidates.size + 2 > 3) {
      admissionLease.release();
      return { ok: false, error: "the live worldline budget is exhausted" };
    }
    this.challengeInFlight.add(comparisonId);
    try {
    // Snapshot the candidate head as the new reference A.
    const wHead = await this.deps.captureHead(cand.dir, join(cand.dir, ".git"), cmp.baseStateId);
    const ncmp = await this.constructComparison({
      sourceRunId: cmp.sourceRunId,
      sourceGitDir: store.sourceGitDir,
      baseStateId: cmp.baseStateId,
      model: cmp.model,
      thinkingLevel: cmp.thinkingLevel,
      expectedCandidates: 2,
      candidates: [
        { label: "A", role: "reference" },
        { label: "B", role: "challenge" },
      ],
      admissionLease,
    });
    const nA = ncmp.candidates.get("A")!;
    const nB = ncmp.candidates.get("B")!;
    nA.headStateId = wHead.commit;
    nB.headStateId = ncmp.baseStateId;
    try {
      await this.createSupportDirs(ncmp);
      // The template is the SHARED BASE (R), not the reference head: the
      // challenger starts from the recorded base. Every directory and tree
      // mutation remains below the retained native comparison binding.
      await this.buildTemplateFromState(ncmp, store, cmp.baseStateId);
      await this.cloneCandidates(ncmp);
      // The reference A receives the candidate head state.
      if (!nA.rootBinding) throw new Error("challenge reference candidate is not natively bound");
      await store.applyState({ stateId: wHead.commit, targetDir: nA.dir, preserveTopLevel: RUNTIME_ALLOWLIST, preserveRelPaths: ncmp.clonedRuntimePaths, boundRootIdentity: promotionIdentityOf(nA.rootBinding) });
      // A's session continues from the candidate leaf; B's session branches
      // at the pre-task anchor (the original run's prompt parent).
      if (!cand.sessionFile) throw new Error("could not fork the reference session");
      const destA = coreSessionFile(nA.sessionDir, "session");
      const destB = coreSessionFile(nB.sessionDir, "session");
      const forkA = await this.forkCoreSession(ncmp, {
        sourceSessionFile: cand.sessionFile,
        destinationSessionFile: destA,
      });
      if (!forkA.ok) {
        const uncertain = await this.recordUncertainSession(ncmp, forkA.sessionFile, forkA.error);
        throw new Error(`could not fork the reference session: ${uncertain}`);
      }
      this.ensureComparisonLive(ncmp);
      const throughB = requireStorageSeq(run.promptParentEntryId, "the challenger session address is missing", { allowRoot: true });
      const sourceB = run.sessionBranchFile ?? run.sessionFile ?? cand.sessionFile;
      const forkB = await this.forkCoreSession(ncmp, {
        sourceSessionFile: sourceB,
        destinationSessionFile: destB,
        throughSeq: throughB,
      });
      if (!forkB.ok) {
        const uncertain = await this.recordUncertainSession(ncmp, forkB.sessionFile, forkB.error);
        throw new Error(`could not fork the challenger session: ${uncertain}`);
      }
      this.ensureComparisonLive(ncmp);
      nA.sessionFile = destA;
      nB.sessionFile = destB;
      await this.copyCoreResources(ncmp);
      this.ensureComparisonLive(ncmp);
      // B replays the original task automatically (structured control).
      await this.writeControl(nA, { opId: randomUUID(), action: "none" });
      await this.writeControl(nB, {
        opId: randomUUID(),
        action: "structured",
        content: [{ type: "text", text: challengedPrompt(payload.text, profile) }, ...payload.images],
      });
      await this.launch.launchCandidate(ncmp, nA, wHead.commit);
      await this.launch.launchCandidate(ncmp, nB, ncmp.baseStateId);
      ncmp.phase = "running";
      // Drop the source from the live budget immediately. Teardown waits
      // on process group signals; do not hold the IPC handler for that.
      cmp.phase = "error";
      void this.teardown(comparisonId, "discarded", null);
      return { ok: true, comparisonId: ncmp.id };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.teardown(ncmp.id, "error", message);
      await this.deps.releaseState(wHead.commit);
      return { ok: false, error: message };
    }
    } finally {
      admissionLease.release();
      this.challengeInFlight.delete(comparisonId);
    }
  }

  /** The ignored/generated writes a promotion would exclude (metadata).
   *  The runtime allowlist (node_modules, .venv, venv) is a template input,
   *  not a candidate write: it never counts. */
  async ignoredWrites(comparisonId: string, label: "A" | "B"): Promise<{ count: number; bytes: number } | null> {
    const cmp = this.comparisons.get(comparisonId);
    const cand = cmp?.candidates.get(label);
    if (!cmp || !cand) return { count: 0, bytes: 0 };
    try {
      const ignored = await gitIgnoredFiles(cand.dir);
      let count = 0;
      let bytes = 0;
      const ignoredRuntimeSet = new Set(cmp.clonedRuntimePaths);
      for (const p of ignored) {
        if (!p || count >= MAX_IGNORED_FILES || bytes >= MAX_IGNORED_BYTES) continue;
        const normalized = p.replace(/\\/g, "/");
        if (RUNTIME_ALLOWLIST.includes(normalized.split("/")[0]!)) continue;
        if ([...ignoredRuntimeSet].some((rt) => normalized === rt || normalized.startsWith(`${rt}/`))) continue;
        count++;
        try {
          bytes = Math.min(MAX_IGNORED_BYTES, bytes + (await diskFs.lstat(join(cand.dir, p))).size);
        } catch {
          /* The file can disappear before it is measured. */
        }
      }
      return { count, bytes };
    } catch {
      return null;
    }
  }

  /** True when a candidate has source changes or session activity (§6.11). */
  async activeCandidates(): Promise<number> {
    let active = 0;
    for (const cmp of this.comparisons.values()) {
      // User sessions retain their files when a project closes.
      if (cmp.sourceRunId === null) continue;
      for (const cand of cmp.candidates.values()) {
        if (cand.state === "discarded" || cand.state === "error" || cand.state === "promoted") continue;
        // A missing or grown session is already active. Core status cannot
        // change that count, and the request would wait behind the one
        // in-flight capture.
        const bytes = cand.sessionFile ? sessionBundleBytes(cand.sessionFile) : null;
        if (bytes === null || bytes > 1024) {
          active++;
          continue;
        }
        try {
          const changes = await gitWorkingChanges(cand.dir);
          if (changes.length > 0) active++;
        } catch {
          /* unreachable — count as active */
          active++;
        }
      }
    }
    return active;
  }

  /** The comparison and candidate behind one terminal, or null. */
  candidateContextOf(terminalId: string): { sourceRunId: string | null; sessionFile: string | null; baseStateId: string | null } | null {
    const hit = this.launch.terminalToComparison.get(terminalId);
    if (!hit) return null;
    const cmp = this.comparisons.get(hit.comparisonId);
    const cand = cmp?.candidates.get(hit.label);
    if (!cmp || !cand) return null;
    return { sourceRunId: cmp.sourceRunId, sessionFile: cand.sessionFile, baseStateId: cmp.baseStateId };
  }

  /** The sandbox launch facts of a candidate terminal, or null. */
  candidateSandboxOf(terminalId: string): {
    root: string;
    profilePath: string;
    homeDir: string;
    tmpDir: string;
    eventsDir: string;
    profileBinding?: BoundPromotionDirectory;
    profileLeaf?: BoundPromotionExpectedLeaf;
  } | null {
    const hit = this.launch.terminalToComparison.get(terminalId);
    if (!hit) return null;
    const cand = this.comparisons.get(hit.comparisonId)?.candidates.get(hit.label);
    if (!cand) return null;
    const profileRoot = this.comparisons.get(hit.comparisonId)?.profilesBinding;
    const profileBinding = profileRoot
      ? { path: profileRoot.path, dev: profileRoot.dev, ino: profileRoot.ino }
      : undefined;
    return { root: cand.dir, profilePath: cand.profilePath, homeDir: cand.homeDir, tmpDir: cand.tmpDir, eventsDir: cand.eventsDir, profileBinding, profileLeaf: cand.profileLeaf };
  }

  // ------------------------------------------------------ details on demand ----

  /** Compute one candidate's comparison details (WORLDLINES §6.9). */
  async details(comparisonId: string, label: "A" | "B"): Promise<{ ok: boolean; details?: WorldlineDetails; error?: string }> {
    const cmp = this.comparisons.get(comparisonId);
    const cand = cmp?.candidates.get(label);
    if (!cmp || !cand) return { ok: false, error: "candidate not found" };
    if (!cmp.baseCommit) return { ok: false, error: "the comparison base is missing" };
    let primaryCommit: string | null = null;
    try {
      const changed = await changedFiles(cmp, cand);
      // Provenance: the unowned edits of the source run (§6.9).
      const unownedEdits = this.runOf(cmp.sourceRunId)?.unownedEdits ?? 0;
      // Ignored/generated runtime fingerprints: metadata only, bounded.
      const ignored = await this.ignoredWrites(comparisonId, label);
      // Conflict status against the current primary source: capture P and
      // merge the candidate head against it (on demand, WORLDLINES §6.9).
      // Null means the check did not complete — never treat that as clean.
      let conflicts: string[] | null = null;
      let conflictError: string | null = null;
      primaryCommit = await this.deps.capturePrimary();
      if (primaryCommit && cmp.baseStateId) {
        try {
          const store = await this.deps.getStore();
          if (!store) {
            conflictError = "the snapshot store is unavailable";
          } else {
            const wHead = await this.deps.captureHead(cand.dir, join(cand.dir, ".git"), cmp.baseStateId);
            await this.setCandidateHead(cmp.id, label, wHead.commit);
            const merged = await store.merge3(wHead.commit, primaryCommit);
            if (!merged.ok && merged.tree) conflicts = merged.conflicts;
            else if (!merged.ok && !merged.tree) conflicts = [merged.reason ?? "merge failed"];
            else conflicts = [];
          }
        } catch (err) {
          conflictError = err instanceof Error ? err.message : String(err);
        }
      } else if (!primaryCommit) {
        conflictError = "could not capture the primary";
      } else {
        conflictError = "the comparison base is missing";
      }
      return {
        ok: true,
        details: {
          id: `${cmp.id}-${label.toLowerCase()}`,
          comparisonId: cmp.id,
          label,
          state: cand.state,
          error: cand.error,
          sourceRunId: cmp.sourceRunId,
          comparisonBaseStateId: cand.comparisonBaseStateId,
          promotionBaseStateId: cand.promotionBaseStateId,
          headStateId: cand.headStateId,
          model: cmp.model,
          thinkingLevel: cmp.thinkingLevel,
          createdAt: cmp.createdAt,
          sourceFiles: changed.sourceFiles,
          sourceBytes: changed.sourceBytes,
          changedFiles: changed.files,
          truncated: changed.truncated,
          changedFileCount: changed.total,
          dependencies: await this.dependencyChanges(cmp, cand),
          unownedEdits,
          ignoredFiles: ignored?.count ?? null,
          ignoredBytes: ignored?.bytes ?? null,
          primaryConflicts: conflicts,
          conflictError,
          version: cand.version,
          ageMs: Date.now() - cmp.createdAt,
        },
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (primaryCommit) await this.deps.releaseState(primaryCommit);
    }
  }

  /** Read one file from a candidate tree. */
  async fileOf(comparisonId: string, label: "A" | "B", relPath: string): Promise<{ ok: boolean; content?: string; mode?: string; error?: string }> {
    const cmp = this.comparisons.get(comparisonId);
    const cand = cmp?.candidates.get(label);
    if (!cmp || !cand) return { ok: false, error: "candidate not found" };
    if (!isSafeRelativePath(relPath)) return { ok: false, error: "invalid candidate path" };
    const root = resolve(cand.dir);
    const target = resolve(root, relPath);
    if (!isInside(root, target)) return { ok: false, error: "path escapes the candidate tree" };
    try {
      const [canonicalRoot, canonicalTarget] = await Promise.all([realpath(root), realpath(target)]);
      if (!isInside(canonicalRoot, canonicalTarget)) return { ok: false, error: "path escapes the candidate tree" };
      const info = await stat(canonicalTarget);
      if (!info.isFile()) return { ok: false, error: "the candidate path is not a file" };
      if (info.size > MAX_WORLDLINE_FILE_BYTES) return { ok: false, error: "the candidate file is too large" };
      // Git modes for export: any exec bit means 100755, else 100644.
      const mode = (info.mode & 0o111) !== 0 ? "100755" : "100644";
      return { ok: true, content: await readFile(canonicalTarget, "utf8"), mode };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Read one file from the shared comparison base commit. */
  async baseFileOf(comparisonId: string, relPath: string): Promise<{ ok: boolean; content?: string; error?: string }> {
    const cmp = this.comparisons.get(comparisonId);
    if (!cmp || !cmp.baseCommit) return { ok: false, error: "the comparison base is missing" };
    if (!isSafeRelativePath(relPath)) return { ok: false, error: "invalid base path" };
    const anyCand = cmp.candidates.get("A") ?? cmp.candidates.get("B");
    if (!anyCand) return { ok: false, error: "candidate not found" };
    const res = await gitCommitFile(anyCand.dir, cmp.baseCommit!, relPath);
    if (res === null) return { ok: false, error: "file not in the base" };
    if (res.byteLength > MAX_WORLDLINE_FILE_BYTES) return { ok: false, error: "the base file is too large" };
    return { ok: true, content: res.toString() };
  }

  /**
   * Export one candidate as a patch bundle: unified diff plus an evidence
   * summary for a PR body. No git mutation, no network — the bundle lands
   * in the app-owned exports directory for review, `git apply`, or paste.
   */
  async exportCandidate(comparisonId: string, label: "A" | "B"): Promise<{ ok: boolean; path?: string; error?: string }> {
    return exportCandidateRun(
      {
        comparisons: this.comparisons,
        evidenceByComparison: this.evidenceByComparison,
        buildExportPatch: (files) => this.deps.buildExportPatch(files),
        worldsRoot: this.deps.worldsRoot,
        baseFileOf: (cid, relPath) => this.baseFileOf(cid, relPath),
        fileOf: (cid, candidateLabel, relPath) => this.fileOf(cid, candidateLabel, relPath),
        captureHead: async (cid, candidateLabel) => {
          const c = this.comparisons.get(cid);
          const cd = c?.candidates.get(candidateLabel);
          if (!c || !cd) return { ok: false, error: "candidate not found" };
          try {
            const head = await this.deps.captureHead(cd.dir, join(cd.dir, ".git"), c.baseStateId);
            return { ok: true, commit: head.commit, tree: head.tree };
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        },
      },
      comparisonId,
      label,
    );
  }


  /**
   * Gather one candidate's changed files for commit-message drafting. Read
   * only: the base comes from the store blob for `comparisonBaseStateId`, the
   * head from the candidate working tree through the same bounded reader the
   * export path uses. Empty when nothing changed.
   */
  async gatherCommitDiffInputs(
    comparisonId: string,
    label: "A" | "B",
  ): Promise<{ ok: true; root: string; files: CommitDiffFile[]; model: string | null } | { ok: false; error: string }> {
    const cmp = this.comparisons.get(comparisonId);
    const cand = cmp?.candidates.get(label);
    if (!cmp || !cand) return { ok: false, error: "candidate not found" };
    if (cand.state === "discarded" || cand.state === "error") {
      return { ok: false, error: "only a live candidate can be summarized" };
    }
    const baseStateId = cand.comparisonBaseStateId;
    if (!baseStateId) return { ok: false, error: "the comparison base is missing" };
    let store: SnapshotStore | null;
    try {
      store = await this.deps.getStore(cmp.primaryRoot);
    } catch (err) {
      return { ok: false, error: `could not open the snapshot store: ${errorDetail(err)}` };
    }
    if (!store) return { ok: false, error: "recording is not available" };
    let changed: WorldlineChangedFile[];
    try {
      changed = (await changedFiles(cmp, cand)).files;
    } catch (err) {
      return { ok: false, error: `could not list candidate changes: ${errorDetail(err)}` };
    }
    if (changed.length === 0) return { ok: false, error: "no candidate changes to summarize" };
    // Same bounds as export: cap files and per-file contents; the commit
    // context is truncated again by its own byte budget downstream.
    const capped = changed.slice(0, MAX_EXPORT_FILES);
    const gathered: Array<CommitDiffFile | null> = new Array(capped.length).fill(null);
    // Retain a bounded amount of text for the prompt; the first file always
    // fits so a single large change still gets summarized as a stub.
    const MAX_RETAINED_TEXT = 1024 * 1024;
    let retainedText = 0;
    const GATHER_CONCURRENCY = 8;
    let nextFile = 0;
    const gatherOne = async (file: WorldlineChangedFile): Promise<CommitDiffFile | null> => {
      if (!isSafeRelativePath(file.relPath)) return null;
      // A patch/diff cannot represent newline names; they stay unsummarized.
      if (file.relPath.includes("\n")) return null;
      let before: string | null = null;
      let after: string | null = null;
      if (file.status !== "created") {
        try {
          const blob = await store.readBlob(baseStateId, file.relPath);
          if (blob !== null && blob.byteLength <= MAX_WORLDLINE_FILE_BYTES) before = blob.toString("utf8");
        } catch {
          /* unreadable base: the file is summarized without a before side */
        }
      }
      if (file.status !== "deleted") {
        const head = await this.fileOf(comparisonId, label, file.relPath);
        if (head.ok) after = head.content ?? null;
      }
      if (before === null && after === null) return null;
      const entry: CommitDiffFile = { relPath: file.relPath, before, after, status: file.status };
      const chars = (before?.length ?? 0) + (after?.length ?? 0);
      if (retainedText > 0 && retainedText + chars > MAX_RETAINED_TEXT) return null;
      retainedText += chars;
      return entry;
    };
    await Promise.all(
      Array.from({ length: Math.min(GATHER_CONCURRENCY, capped.length) }, async () => {
        while (nextFile < capped.length) {
          const index = nextFile++;
          gathered[index] = await gatherOne(capped[index]!);
        }
      }),
    );
    const files = gathered.filter((entry): entry is CommitDiffFile => entry !== null);
    if (files.length === 0) return { ok: false, error: "no candidate changes to summarize" };
    return { ok: true, root: cmp.primaryRoot, files, model: cmp.model };
  }


  /** Declared dependency differences between base and head. */
  private async dependencyChanges(cmp: ComparisonState, cand: CandidateState): Promise<DependencyChange[]> {
    const out: DependencyChange[] = [];
    for (const file of ["package.json", "pyproject.toml"]) {
      try {
        const base = await gitCommitFile(cand.dir, cmp.baseCommit!, file);
        const head = await this.fileOf(cmp.id, cand.label, file);
        if (base === null || !head.ok || head.content === undefined) continue;
        const diff = this.dependencyChangeOf(file, base.toString(), head.content);
        if (diff) out.push(diff);
      } catch {
        /* the file is not comparable */
      }
    }
    return out;
  }

  /** One dependency difference record, or null when nothing changed. */
  private dependencyChangeOf(file: string, baseText: string, headText: string): DependencyChange | null {
    try {
      const diff = dependencyDiff(baseText, headText);
      if (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0) return null;
      return { file, added: diff.added, removed: diff.removed, changed: diff.changed };
    } catch {
      return null;
    }
  }

  /** The sandbox facts the evidence engine needs for one candidate. */
  evidenceTarget(comparisonId: string, label: "A" | "B"): {
    root: string;
    profilePath: string;
    homeDir: string;
    tmpDir: string;
    state: WorldlineState;
    terminalId: string | null;
    eventsDir: string;
    profileBinding?: BoundPromotionDirectory;
    profileLeaf?: BoundPromotionExpectedLeaf;
    version: number;
    headStateId: string | null;
  } | null {
    const cmp = this.comparisons.get(comparisonId);
    const cand = cmp?.candidates.get(label);
    if (!cmp || !cand) return null;
    return {
      root: cand.dir,
      profilePath: cand.profilePath,
      homeDir: cand.homeDir,
      tmpDir: cand.tmpDir,
      state: cand.state,
      terminalId: cand.terminalId,
      eventsDir: cand.eventsDir,
      profileBinding: cmp.profilesBinding
        ? { path: cmp.profilesBinding.path, dev: cmp.profilesBinding.dev, ino: cmp.profilesBinding.ino }
        : undefined,
      profileLeaf: cand.profileLeaf,
      version: cand.version,
      headStateId: cand.headStateId,
    };
  }

  // ------------------------------------------------------------ fork-run ----

  async challenge(runId: string, profile: ChallengeProfile): Promise<{ ok: boolean; comparisonId?: string; error?: string }> {
    const run = this.runOf(runId);
    if (!run) return { ok: false, error: "run not found" };
    if (!run.promptPayloadFile) return { ok: false, error: "the run has no captured task to replay" };
    const inFlightKey = `run:${runId}`;
    if (this.challengeInFlight.has(inFlightKey)) return { ok: false, error: "a challenge is already launching" };
    this.challengeInFlight.add(inFlightKey);
    try {
      return await this.forkRun(runId, { challengeProfile: profile });
    } finally {
      this.challengeInFlight.delete(inFlightKey);
    }
  }

  async forkRun(runId: string, opts: { challengeProfile?: ChallengeProfile } = {}): Promise<{ ok: boolean; comparisonId?: string; error?: string }> {
    await this.ready;
    const run = this.runOf(runId);
    if (!run) return { ok: false, error: "run not found" };
    // Eligibility (WORLDLINES §6.5): replayable run with complete states.
    if (!run.replayable) return { ok: false, error: run.reason ?? "the run is not replayable" };
    if (!isCoreRun(run)) {
      run.replayable = false;
      run.reason = "core is the only engine";
      return { ok: false, error: run.reason };
    }
    if (!run.startStateId || !run.settledStateId) return { ok: false, error: "the run has no complete source checkpoints" };
    if (!run.sessionBranchFile) return { ok: false, error: "the run has no session branch copy" };
    const source = await admitWorldlineForkSource(this.deps, run.trustHashes);
    if (!source.ok) return source;
    const { store } = source;
    // Budgets (WORLDLINES §9): prompt payload caps. A present file that
    // cannot be parsed is not an empty prefill — Challenge would auto-run it.
    const payloadRead = await this.readPromptPayload(run);
    if (opts.challengeProfile && payloadRead.kind !== "ok") {
      return {
        ok: false,
        error: payloadRead.kind === "absent" ? "the run has no captured task to replay" : payloadRead.error,
      };
    }
    if (payloadRead.kind === "unreadable") {
      return { ok: false, error: payloadRead.error };
    }
    const startupPayload = payloadRead.kind === "ok" ? payloadRead.payload : EMPTY_PROMPT_PAYLOAD;

    const uncertaintyAdmission = await this.acquireUncertainComparisonAdmission();
    if (!uncertaintyAdmission.ok) return { ok: false, error: uncertaintyAdmission.error };
    // Inside the admission gate: the owner serializes creators, so this sees
    // every materialized rival instead of racing it.
    if (this.liveWorldlineCount() + 2 > 3) {
      uncertaintyAdmission.lease.release();
      return { ok: false, error: "the live worldline budget is exhausted" };
    }
    let cmp: ComparisonState;
    try {
      cmp = await this.createComparison(run, opts.challengeProfile, uncertaintyAdmission.lease);
    } catch (error) {
      uncertaintyAdmission.lease.release();
      throw error;
    }
    try {
      cmp.sourceGitDir = store.sourceGitDir;
      cmp.primaryRoot = store.sourceRoot;
      await this.buildTemplate(cmp, store, run);
      // Saturates at the limit; +1 distinguishes "at cap" from "over cap".
      const cowSkip = cmp.clonedRuntimeCowPaths.length > 0 ? new Set(cmp.clonedRuntimeCowPaths) : undefined;
      const templateBytes = cowSkip
        ? await measurePromotionTreeBytes(cmp.templateDir, BigInt(MAX_TEMPLATE_BYTES) + 1n, cowSkip)
        : await measurePromotionTreeBytes(cmp.templateDir, BigInt(MAX_TEMPLATE_BYTES) + 1n);
      if (templateBytes > BigInt(MAX_TEMPLATE_BYTES)) {
        throw new Error(`the comparison template exceeds the 2 GB budget (${(Number(templateBytes) / 1e9).toFixed(1)} GB)`);
      }
      await this.cloneCandidates(cmp);
      await this.applySettledToA(cmp, store, run);
      const aBytes = cowSkip
        ? await measurePromotionTreeBytes(cmp.candidates.get("A")!.dir, BigInt(MAX_CANDIDATE_BYTES) + 1n, cowSkip)
        : await measurePromotionTreeBytes(cmp.candidates.get("A")!.dir, BigInt(MAX_CANDIDATE_BYTES) + 1n);
      if (aBytes > BigInt(MAX_CANDIDATE_BYTES)) {
        throw new Error(`candidate A exceeds the 1 GB budget (${(Number(aBytes) / 1e9).toFixed(1)} GB)`);
      }
      await this.createSupportDirs(cmp);
      await this.forkSessions(cmp, run);
      await this.copyCoreResources(cmp);
      await this.writeStartupControls(cmp, startupPayload, opts.challengeProfile);
      await this.launchCandidates(cmp, run);
      cmp.phase = "running";
      return { ok: true, comparisonId: cmp.id };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.teardown(cmp.id, "error", message);
      return { ok: false, error: message };
    } finally {
      uncertaintyAdmission.lease.release();
    }
  }

  /**
   * Allocate the comparison directory, write marker/manifest, and fill
   * ComparisonState plus CandidateState support paths. Callers set head
   * state and continue their own session, template, and launch path.
   */
  private async constructComparison(spec: ComparisonConstruction): Promise<ComparisonState> {
    const { id, dir, identity: rootIdentity } = await this.allocateComparisonDirectory();
    const rootBinding: BoundPromotionDirectory = { path: dir, dev: rootIdentity.dev, ino: rootIdentity.ino, capability: rootIdentity.capability };
    spec.admissionLease?.bind?.(id);
    // The marker proves ownership before any cleanup deletes the dir.
    const createdAt = Date.now();
    const markerLeaf = await writeComparisonMarkerBound(rootBinding);
    const manifestLeaf = await writeComparisonManifestBound(rootBinding, {
      id,
      sourceRunId: spec.sourceRunId,
      ...(spec.sourceRunId === null && spec.baseStateId ? { session: {
        ...(spec.sourceSessionFile ? { sourceSessionFile: spec.sourceSessionFile } : {}),
        primaryStateId: spec.baseStateId, primaryRoot: this.deps.primaryRoot, baseStateId: spec.baseStateId, sourceGitDir: spec.sourceGitDir, model: spec.model, thinkingLevel: spec.thinkingLevel,
      } } : {}),
      createdAt,
      status: "creating",
      expectedCandidates: spec.expectedCandidates,
      candidates: {},
      uncertainSessionArtifacts: [],
    }, { state: { type: "missing" } });
    const cmp: ComparisonState = {
      id,
      dir,
      rootIdentity,
      rootBinding,
      templateDir: join(dir, "template"),
      markerLeaf,
      manifestLeaf,
      sourceRunId: spec.sourceRunId,
      sourceSessionFile: spec.sourceSessionFile,
      primaryStateId: spec.sourceRunId === null ? spec.baseStateId ?? undefined : undefined,
      sourceGitDir: spec.sourceGitDir,
      primaryRoot: this.deps.primaryRoot,
      baseCommit: null,
      baseStateId: spec.baseStateId,
      model: spec.model,
      thinkingLevel: spec.thinkingLevel,
      engine: "core",
      expectedCandidates: spec.expectedCandidates,
      uncertainSessionArtifacts: [],
      manifestWriteFailed: false,
      teardownPromise: null,
      removeUncertainRequested: false,
      clonedRuntimePaths: [],
      clonedRuntimeCowPaths: [],
      createdAt,
      candidates: new Map(),
      phase: "creating",
      error: null,
    };
    for (const { label, role } of spec.candidates) {
      const supportDir = join(dir, `${label}-support`);
      cmp.candidates.set(label, {
        label,
        role,
        dir: join(dir, label),
        supportDir,
        homeDir: join(supportDir, "home"),
        sessionDir: join(supportDir, "sessions"),
        eventsDir: join(supportDir, "events"),
        tmpDir: join(supportDir, "tmp"),
        cacheDir: join(supportDir, "cache"),
        profilePath: join(dir, "profiles", `${label}.sb`),
        sessionFile: null,
        comparisonBaseStateId: spec.baseStateId,
        promotionBaseStateId: spec.baseStateId,
        headStateId: null,
        headCommit: Promise.resolve(),
        terminalId: null,
        pid: null,
        lstart: null,
        state: "creating",
        version: 1,
        error: null,
      });
    }
    this.comparisons.set(id, cmp);
    // Expose preparation before template/session work or a pending startup
    // handshake. Readiness is published only by the confirmed launch owner.
    for (const cand of cmp.candidates.values()) this.pushUpdate(cmp, cand);
    return cmp;
  }

  private async createComparison(run: RunRecord, challengeProfile?: ChallengeProfile, uncertainAdmissionLease: UncertainComparisonAdmissionLease | null = null): Promise<ComparisonState> {
    const cmp = await this.constructComparison({
      sourceRunId: run.id,
      sourceGitDir: "",
      baseStateId: run.startStateId,
      model: run.model,
      thinkingLevel: run.thinkingLevel,
      expectedCandidates: 2,
      candidates: [
        { label: "A", role: "reference" },
        { label: "B", role: challengeProfile ? "challenge" : "alternative" },
      ],
      admissionLease: uncertainAdmissionLease,
    });
    for (const cand of cmp.candidates.values()) {
      cand.headStateId = cand.label === "A" ? run.settledStateId : run.startStateId;
    }
    return cmp;
  }

  /** The comparison template: base source bytes plus independent git. */
  private async buildTemplate(cmp: ComparisonState, store: SnapshotStore, run: RunRecord): Promise<void> {
    await this.buildTemplateFromState(cmp, store, run.startStateId!);
  }

  /** Build a descriptor-bound template from one store state. */
  private async buildTemplateFromState(cmp: ComparisonState, store: SnapshotStore, stateId: string | null): Promise<void> {
    if (!stateId) throw new Error("comparison template state is missing");
    await refreshComparisonBindings(cmp);
    const templateBinding = await createSnapshotTemplateDirectory(cmp);
    const baseCommit = await store.template({
      stateId,
      targetDir: cmp.templateDir,
      sourceObjectsDir: join(cmp.sourceGitDir, "objects"),
      boundRootIdentity: promotionIdentityOf(templateBinding),
    });
    // The template repo has exactly one commit ("termina base"). Its SHA
    // is the shared comparison base for both candidates.
    cmp.baseCommit = baseCommit;
    // Clone or copy ignored runtime dependencies into the template.
    const sourceRoot = this.primaryRootBinding;
    if (!sourceRoot) throw new Error("primary root is not natively bound");
    const runtimeEntries: Array<{ relPath: string; allowFallbackCopy: boolean }> = [];
    for (const name of RUNTIME_ALLOWLIST) {
      try {
        const info = await lstatPath(join(sourceRoot.path, name), { bigint: true });
        if (info.isDirectory() && !info.isSymbolicLink()) runtimeEntries.push({ relPath: name, allowFallbackCopy: true });
      } catch {
        /* absent */
      }
    }
    if (platformHasCopyOnWrite()) {
      const cowExtra = await this.discoverExtraCowRuntimeDirs(sourceRoot.path);
      for (const relPath of cowExtra) runtimeEntries.push({ relPath, allowFallbackCopy: false });
    }
    let cowSupportedOnVolume = platformHasCopyOnWrite();
    for (const entry of runtimeEntries) {
      if (!entry.allowFallbackCopy && !cowSupportedOnVolume) continue;
      const components = entry.relPath.split("/");
      // Never collide if the repo actually tracked files under this path.
      const existsInTemplate = await lstatPath(join(cmp.templateDir, ...components)).then(() => true, () => false);
      if (existsInTemplate) continue;
      const destParent = components.length > 1
        ? await ensureBoundRelativeDirectory(templateBinding, components.slice(0, -1), "template runtime parent")
        : templateBinding;
      try {
        const cloned = await boundPromotionCloneTree({
          sourceRoot: sourceRoot.path,
          sourceRootIdentity: promotionIdentityOf(sourceRoot),
          sourceComponents: components,
          destinationRoot: destParent.path,
          destinationRootIdentity: promotionIdentityOf(destParent),
          destinationComponents: [components.at(-1)!],
          maxBytes: MAX_TEMPLATE_BYTES,
          durability: "ephemeral",
          allowFallbackCopy: entry.allowFallbackCopy,
        });
        cmp.clonedRuntimePaths.push(entry.relPath);
        if (cloned.mode === "clonefile") {
          cmp.clonedRuntimeCowPaths.push(entry.relPath);
        } else {
          cowSupportedOnVolume = false;
        }
      } catch (err) {
        if (!entry.allowFallbackCopy) {
          cowSupportedOnVolume = false;
          continue;
        }
        throw err;
      }
    }
    if (cmp.clonedRuntimePaths.length > 0 && cmp.rootBinding) {
      try {
        const loaded = await readComparisonManifestBound(cmp.rootBinding, cmp.manifestLeaf);
        loaded.manifest.clonedRuntimePaths = [...cmp.clonedRuntimePaths];
        cmp.manifestLeaf = await writeComparisonManifestBound(cmp.rootBinding, loaded.manifest, loaded.leaf);
      } catch {
        cmp.manifestWriteFailed = true;
      }
    }
  }

  /** Discover extra gitignored runtime trees (`target/` and depth 1–2 monorepo `node_modules`). */
  private async discoverExtraCowRuntimeDirs(primaryRoot: string): Promise<string[]> {
    const candidates: string[] = [];
    for (const name of COW_RUNTIME_ALLOWLIST) {
      if (RUNTIME_ALLOWLIST.includes(name)) continue;
      try {
        const info = await lstatPath(join(primaryRoot, name), { bigint: true });
        if (info.isDirectory() && !info.isSymbolicLink()) candidates.push(name);
      } catch {
        /* absent */
      }
    }
    const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: primaryRoot, rel: "", depth: 0 }];
    while (queue.length > 0 && candidates.length < MAX_MONOREPO_RUNTIME_DIRS) {
      const current = queue.shift()!;
      if (current.depth > MAX_MONOREPO_SCAN_DEPTH) continue;
      let entries;
      try {
        entries = await diskFs.readdir(current.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name === ".git" || COW_RUNTIME_ALLOWLIST.includes(entry.name)) {
          if (current.depth >= 1 && entry.name === MONOREPO_RUNTIME_DIR && candidates.length < MAX_MONOREPO_RUNTIME_DIRS) {
            candidates.push(current.rel ? `${current.rel}/${entry.name}` : entry.name);
          }
          continue;
        }
        if (entry.name.startsWith(".")) continue;
        if (current.depth < MAX_MONOREPO_SCAN_DEPTH) {
          const childRel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
          queue.push({ abs: join(current.abs, entry.name), rel: childRel, depth: current.depth + 1 });
        }
      }
    }
    if (candidates.length === 0) return [];
    try {
      return await gitCheckIgnored(primaryRoot, candidates);
    } catch {
      return [];
    }
  }

  /** Clone (APFS CoW when supported) or copy the template into A and B. */
  private async cloneCandidates(cmp: ComparisonState): Promise<void> {
    await refreshComparisonBindings(cmp);
    const template = cmp.templateBinding;
    const root = cmp.rootBinding;
    if (!template || !root) throw new Error("comparison roots are not natively bound");
    for (const cand of cmp.candidates.values()) {
      const cloned = await boundPromotionCloneTree({
        sourceRoot: root.path,
        sourceRootIdentity: promotionIdentityOf(root),
        sourceComponents: ["template"],
        destinationRoot: root.path,
        destinationRootIdentity: promotionIdentityOf(root),
        destinationComponents: [cand.label],
        maxBytes: MAX_CANDIDATE_BYTES,
        durability: "ephemeral",
      });
      const binding: BoundPromotionDirectory = {
        path: cand.dir,
        dev: cloned.identity.dev,
        ino: cloned.identity.ino,
        capability: cloned.identity.capability,
      };
      cand.rootBinding = binding;
      cand.rootIdentity = promotionIdentityOf(binding);
    }
  }

  /** Candidate A receives the settled source state. */
  private async applySettledToA(cmp: ComparisonState, store: SnapshotStore, run: RunRecord): Promise<void> {
    const a = cmp.candidates.get("A")!;
    await refreshComparisonBindings(cmp);
    if (!a.rootBinding) throw new Error("candidate A root is not natively bound");
    await store.applyState({ stateId: run.settledStateId!, targetDir: a.dir, preserveTopLevel: RUNTIME_ALLOWLIST, preserveRelPaths: cmp.clonedRuntimePaths, boundRootIdentity: promotionIdentityOf(a.rootBinding) });
  }

  /** Fork both session bundles through the session worker. */
  private async forkSessions(cmp: ComparisonState, run: RunRecord): Promise<void> {
    if (cmp.engine !== "core") throw new Error("core is the only engine");
    await this.forkCoreSessions(cmp, run);
  }

  private async forkCoreSessions(cmp: ComparisonState, run: RunRecord): Promise<void> {
    const source = run.sessionBranchFile!;
    const a = cmp.candidates.get("A")!;
    const b = cmp.candidates.get("B")!;
    const destA = coreSessionFile(a.sessionDir, "session");
    const destB = coreSessionFile(b.sessionDir, "session");
    const throughA = requireStorageSeq(run.settledEntryId, "the settled session address is missing");
    const throughB = requireStorageSeq(run.promptParentEntryId, "the alternative session address is missing", { allowRoot: true });
    const forkA = await this.forkCoreSession(cmp, {
      sourceSessionFile: source,
      destinationSessionFile: destA,
      throughSeq: throughA,
    });
    if (!forkA.ok) {
      const uncertain = await this.recordUncertainSession(cmp, forkA.sessionFile, forkA.error);
      throw new Error(`could not fork the reference session: ${uncertain}`);
    }
    const forkB = await this.forkCoreSession(cmp, {
      sourceSessionFile: source,
      destinationSessionFile: destB,
      throughSeq: throughB,
    });
    if (!forkB.ok) {
      const uncertain = await this.recordUncertainSession(cmp, forkB.sessionFile, forkB.error);
      throw new Error(`could not fork the alternative session: ${uncertain}`);
    }
    this.ensureComparisonLive(cmp);
    a.sessionFile = destA;
    b.sessionFile = destB;
  }

  private async safePromptPayloadPath(run: { promptPayloadFile: string | null; promptEventsDir?: string | null }): Promise<string | null> {
    const file = run.promptPayloadFile;
    if (!file || file.includes("/") || file.includes("\\")) return null;
    try {
      const dir = run.promptEventsDir ?? this.deps.primaryEventsDir;
      const [canonicalDir, canonicalFile] = await Promise.all([realpath(dir), realpath(join(dir, file))]);
      const rel = relative(canonicalDir, canonicalFile);
      return rel && !rel.startsWith("..") && !isAbsolute(rel) ? canonicalFile : null;
    } catch {
      return null;
    }
  }

  /** Read the prompt payload file (text, images, injected context). Off the main thread via the shared reader (issue #60). */
  private async readPromptPayload(run: { promptPayloadFile: string | null; promptEventsDir?: string | null }): Promise<PromptPayloadLookup> {
    const file = run.promptPayloadFile;
    if (!file) return { kind: "absent" };
    if (file.includes("/") || file.includes("\\")) {
      return { kind: "unreadable", error: "the prompt payload path is invalid" };
    }
    const path = await this.safePromptPayloadPath(run);
    if (!path) return { kind: "unreadable", error: "the prompt payload is unavailable" };
    const offload = this.deps.readPromptPayload;
    const payload = await readPromptPayloadResult(path, {
      maxBytes: MAX_PROMPT_BYTES,
      textCap: 64000,
      contextCap: 16000,
      offload: (p, maxBytes, textCap, contextCap) => offload({ path: p, maxBytes, textCap, contextCap }),
    });
    if (!payload.ok) {
      return { kind: "unreadable", error: describePromptPayloadFailure(payload.reason) };
    }
    return { kind: "ok", payload: payload.payload };
  }

  /** Support directories: home, sessions, events, tmp, cache. */
  private async createSupportDirs(cmp: ComparisonState): Promise<void> {
    await refreshComparisonBindings(cmp);
    const root = cmp.rootBinding;
    if (!root) throw new Error("comparison root is not natively bound");
    if (!cmp.profilesBinding) cmp.profilesBinding = await ensureBoundChildDirectory(root, "profiles", true);
    if (!cmp.sessionWorkspaceBinding) cmp.sessionWorkspaceBinding = await ensureBoundChildDirectory(root, "session-workspace", true);
    for (const cand of cmp.candidates.values()) {
      if (!cand.supportBinding) cand.supportBinding = await ensureBoundChildDirectory(root, `${cand.label}-support`, true);
      if (!cand.homeBinding) cand.homeBinding = await ensureBoundChildDirectory(cand.supportBinding, "home", true);
      if (!cand.sessionBinding) cand.sessionBinding = await ensureBoundChildDirectory(cand.supportBinding, "sessions", true);
      if (!cand.eventsBinding) cand.eventsBinding = await ensureBoundChildDirectory(cand.supportBinding, "events", true);
      if (!cand.tmpBinding) cand.tmpBinding = await ensureBoundChildDirectory(cand.supportBinding, "tmp", true);
      if (!cand.cacheBinding) cand.cacheBinding = await ensureBoundChildDirectory(cand.supportBinding, "cache", true);
    }
  }

  /** Copy agent-core auth and user skills into each candidate home. */
  private async copyCoreResources(cmp: ComparisonState): Promise<void> {
    const authSrc = join(this.deps.realHome, ".termina", "agent", "auth.json");
    const mcpSrc = join(this.deps.realHome, ".termina", "agent", "mcp.json");
    const agentsSrc = join(this.deps.realHome, ".agents");
    for (const cand of cmp.candidates.values()) {
      if (!cand.homeBinding) throw new Error(`candidate ${cand.label} home is not natively bound`);
      const authDstDir = await ensureBoundChildDirectory(
        await ensureBoundChildDirectory(cand.homeBinding, ".termina", true),
        "agent",
        true,
      );
      await this.copyOptionalAgentFile(authSrc, authDstDir, "auth.json", MAX_AGENT_RESOURCE_BYTES, cand.label);
      await this.copyOptionalAgentFile(mcpSrc, authDstDir, "mcp.json", MAX_MCP_JSON_BYTES, cand.label);
      await this.copyOptionalAgentsTree(agentsSrc, cand, cand.homeBinding);
    }
  }

  /**
   * Copy one optional agent resource. ENOENT on the source is absence (skip);
   * any other source-read or destination-write failure fails the fork.
   */
  private async copyOptionalAgentFile(
    sourcePath: string,
    destination: BoundPromotionDirectory,
    name: string,
    maxBytes: number,
    label: "A" | "B",
  ): Promise<void> {
    let info;
    try {
      info = await stat(sourcePath);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return;
      throw new Error(`could not read ${name} for candidate ${label}: ${errorDetail(error)}`);
    }
    if (!info.isFile() || info.size > maxBytes) return;
    try {
      await copyBoundPrivateFile(sourcePath, destination, name, maxBytes);
    } catch (error) {
      throw new Error(`could not copy ${name} into candidate ${label}: ${errorDetail(error)}`);
    }
  }

  private async copyOptionalAgentsTree(
    agentsSrc: string,
    cand: CandidateState,
    home: BoundPromotionDirectory,
  ): Promise<void> {
    let sourceBinding;
    try {
      sourceBinding = await boundPromotionOpenDirectory({ path: agentsSrc });
    } catch (error) {
      if (isErrno(error, "ENOENT")) return;
      throw new Error(`could not read user skills for candidate ${cand.label}: ${errorDetail(error)}`);
    }
    const destination = await ensureBoundChildDirectory(home, ".agents", true);
    try {
      await boundPromotionCopyTree({
        sourceRoot: agentsSrc,
        sourceRootIdentity: sourceBinding,
        destinationRoot: destination.path,
        destinationRootIdentity: promotionIdentityOf(destination),
        maxBytes: MAX_AGENT_RESOURCE_BYTES,
      });
    } catch (error) {
      throw new Error(`could not copy user skills into candidate ${cand.label}: ${errorDetail(error)}`);
    }
  }

  /** The startup control files: what the bridge does on session start. */
  private async writeStartupControls(cmp: ComparisonState, payload: PromptPayload, challengeProfile?: ChallengeProfile): Promise<void> {
    const promptText = challengeProfile ? challengedPrompt(payload.text, challengeProfile) : payload.text;
    const a = cmp.candidates.get("A")!;
    const b = cmp.candidates.get("B")!;
    await this.writeControl(a, { opId: randomUUID(), action: "none" });
    // A challenge replays the original task with one action; a
    // plain fork prefills it as editable text.
    if (payload.images.length > 0 || challengeProfile) {
      // A challenge appends only its selected fixed constraint; image blocks
      // and the captured task stay unchanged.
      await this.writeControl(b, {
        opId: randomUUID(),
        action: "structured",
        content: [{ type: "text", text: promptText }, ...payload.images],
      });
    } else {
      // Text-only prompt: prefilled and editable in the core editor.
      await this.writeControl(b, { opId: randomUUID(), action: "prefill", text: promptText });
    }
  }

  private async writeControl(cand: CandidateState, control: Record<string, unknown>): Promise<void> {
    if (typeof control.opId === "string" && control.opId.length > 0) cand.startupControlOpId = control.opId;
    const events = cand.eventsBinding;
    if (!events) throw new Error(`candidate ${cand.label} events directory is not natively bound`);
    const fresh = await refreshBoundPromotionDirectory(events);
    cand.eventsBinding = fresh;
    // A producer can consume the one-shot control and exit before confirming.
    // Retire only a missing leaf; an existing replacement must still match
    // the original native identity and content in the bound write below.
    if (cand.controlLeaf) {
      try {
        await lstatPath(join(fresh.path, "startup-control.json"));
      } catch (error) {
        if (!isErrno(error, "ENOENT")) throw error;
        cand.controlLeaf = undefined;
      }
    }
    cand.controlLeaf = await boundPromotionWriteFile({
      root: fresh.path,
      rootIdentity: promotionIdentityOf(fresh),
      components: ["startup-control.json"],
      parentIdentity: promotionIdentityOf(fresh),
      expectedDestination: cand.controlLeaf ?? { state: { type: "missing" } },
      content: Buffer.from(JSON.stringify(control)),
      mode: 0o600,
    });
  }

  /** Launch both candidate agent terminals inside their sandboxes. */
  private async launchCandidates(cmp: ComparisonState, run: RunRecord): Promise<void> {
    for (const cand of cmp.candidates.values()) {
      // Both candidates inherit the captured model and thinking level
      // through the candidate env; B additionally replays the task.
      // The moment chain of each candidate seeds from its own head: A is
      // the settled state, B is the run start.
      const head = cand.label === "A" ? run.settledStateId : run.startStateId;
      await this.launch.launchCandidate(cmp, cand, head);
    }
  }

  /** Record a core destination that may have committed after an uncertain result. */
  private async recordUncertainSession(cmp: ComparisonState, sessionFile: string, error: string): Promise<string> {
    if (!cmp.uncertainSessionArtifacts.some((artifact) => artifact.path === sessionFile)) {
      cmp.uncertainSessionArtifacts.push({ path: sessionFile, error });
    }
    const root = cmp.rootBinding;
    if (!root) {
      cmp.manifestWriteFailed = true;
      return `commit uncertain at ${sessionFile}: ${error}`;
    }
    let manifest: ComparisonManifest;
    let expected: BoundPromotionExpectedLeaf | { state: { type: "missing" } };
    try {
      const freshRoot = await refreshBoundPromotionDirectory(root);
      cmp.rootBinding = freshRoot;
      cmp.rootIdentity = promotionIdentityOf(freshRoot);
      const existing = await readComparisonManifestBound(freshRoot, cmp.manifestLeaf);
      manifest = existing.manifest.id === cmp.id && existing.manifest.sourceRunId === cmp.sourceRunId
        ? existing.manifest
        : comparisonManifestFor(cmp);
      expected = existing.leaf;
    } catch {
      manifest = comparisonManifestFor(cmp);
      expected = cmp.manifestLeaf ?? { state: { type: "missing" } };
    }
    manifest.status = "uncertain";
    manifest.uncertainSessionArtifacts = [...cmp.uncertainSessionArtifacts];
    if (cmp.clonedRuntimePaths.length > 0) manifest.clonedRuntimePaths = [...cmp.clonedRuntimePaths];
    try {
      cmp.manifestLeaf = await writeComparisonManifestBound(cmp.rootBinding!, manifest, expected);
    } catch {
      // The in-memory comparison and its marker are retained. Startup treats
      // the old/missing manifest as unproven and never deletes the directory.
      cmp.manifestWriteFailed = true;
    }
    return `commit uncertain at ${sessionFile}: ${error}`;
  }

  /** The sandboxed launch command for one candidate. */
  private async candidateLaunch(
    cmp: ComparisonState,
    cand: CandidateState,
  ): Promise<{ cmd: string; args: string[]; env: Record<string, string | undefined> }> {
    await refreshComparisonBindings(cmp);
    // A moment comparison has a single candidate: no sibling to deny (the
    // worlds-root deny covers its tree anyway).
    const sibling = cmp.candidates.get(cand.label === "A" ? "B" : "A");
    if (cmp.engine !== "core") throw new Error("core is the only engine");
    const modelCut = cmp.model?.indexOf("/") ?? -1;
    const provider = modelCut > 0 ? cmp.model!.slice(0, modelCut) : null;
    const baseEnv = this.deps.candidateEnv(provider);
    const worldsRoot = this.boundWorldsRootPath();
    const paths: SandboxPaths = {
      candidateRoot: cand.dir,
      candidateSupport: cand.supportDir,
      siblingDir: sibling?.dir ?? join(worldsRoot, "__none__"),
      templateDir: cmp.templateDir,
      worldsRoot,
      primaryRoot: cmp.primaryRoot,
      sourceObjectsDir: join(cmp.sourceGitDir, "objects"),
      realHome: this.deps.realHome,
      storeDir: join(this.deps.userData, "worldlines"),
      primaryEventsDir: this.deps.primaryEventsDir,
      userData: this.deps.userData,
      appReadPaths: this.deps.appReadPaths(),
      agentHomeDir: join(cand.homeDir, ".termina", "agent"),
      denyNetwork: false,
      scratchDirs: sandboxScratchDirs(),
    };
    const profiles = cmp.profilesBinding;
    if (!profiles) throw new Error("comparison profiles directory is not natively bound");
    const freshProfiles = await refreshBoundPromotionDirectory(profiles);
    cmp.profilesBinding = freshProfiles;
    cand.profileLeaf = await boundPromotionWriteFile({
      root: freshProfiles.path,
      rootIdentity: promotionIdentityOf(freshProfiles),
      components: [`${cand.label}.sb`],
      parentIdentity: promotionIdentityOf(freshProfiles),
      expectedDestination: cand.profileLeaf ?? { state: { type: "missing" } },
      content: Buffer.from(buildSandboxProfile(paths)),
      mode: 0o600,
    });
    const session = cand.sessionFile ? parseSessionBundlePath(cand.sessionFile) : null;
    if (!session) throw new Error("the candidate session path is invalid");
    const model = cmp.model && cmp.model.includes("/") ? cmp.model : null;
    const cut = model ? model.indexOf("/") : -1;
    const env: Record<string, string | undefined> = {
      ...baseEnv,
      HOME: cand.homeDir,
      TMPDIR: cand.tmpDir,
      TERMINA_EVENTS_DIR: cand.eventsDir,
      ELECTRON_RUN_AS_NODE: "1",
      TERMINA_CORE_SESSION_FILE: cand.sessionFile ?? undefined,
      TERMINA_CORE_SESSION_ID: session.sessionId,
      TERMINA_CORE_APPROVE: "all",
      TERMINA_WORLDLINE_CANDIDATE: "1",
      ...(sessionBundleHasContent(cand.sessionFile!) ? { TERMINA_CORE_RESUME: "1" } : {}),
      ...(model && cut > 0
        ? { TERMINA_CORE_PROVIDER: model.slice(0, cut), TERMINA_CORE_MODEL: model.slice(cut + 1) }
        : {}),
      // Candidates replay the recorded effort, like primary spawns. There are
      // no --model/--thinking CLI flags; the env is the contract.
      ...(cmp.thinkingLevel ? { TERMINA_CORE_EFFORT: cmp.thinkingLevel } : {}),
    };
    const launch = candidateSandboxLaunch(cand.profilePath, [
      this.deps.electronExecPath,
      this.deps.agentCorePath,
      ...thinkingStartupArgs(this.deps.showThinking()),
    ]);
    return { ...launch, env };
  }

  private async updateManifest(cmp: ComparisonState, cand: CandidateState, attempt?: CandidateLaunchAttempt): Promise<void> {
    try {
      if (attempt) this.launch.ensureLive(cmp, cand, attempt);
      if (!cmp.rootBinding) throw new Error("comparison root is not natively bound");
      const freshRoot = await refreshBoundPromotionDirectory(cmp.rootBinding);
      if (attempt) this.launch.ensureLive(cmp, cand, attempt);
      cmp.rootBinding = freshRoot;
      cmp.rootIdentity = promotionIdentityOf(freshRoot);
      const loaded = await readComparisonManifestBound(freshRoot, cmp.manifestLeaf);
      if (attempt) this.launch.ensureLive(cmp, cand, attempt);
      const manifest = loaded.manifest;
      if (manifest.id !== cmp.id || manifest.sourceRunId !== cmp.sourceRunId) throw new Error("comparison manifest is not complete");
      manifest.candidates[cand.label] = { pid: cand.pid, lstart: cand.lstart, paths: [cand.dir, cand.supportDir] };
      if (manifest.session && cmp.primaryStateId) manifest.session.primaryStateId = cmp.primaryStateId;
      manifest.uncertainSessionArtifacts = [...cmp.uncertainSessionArtifacts];
      if (cmp.clonedRuntimePaths.length > 0) manifest.clonedRuntimePaths = [...cmp.clonedRuntimePaths];
      manifest.status = manifest.uncertainSessionArtifacts.length > 0
        ? "uncertain"
        : Object.keys(manifest.candidates).length === cmp.expectedCandidates
          ? "complete"
          : "creating";
      if (attempt) this.launch.ensureLive(cmp, cand, attempt);
      cmp.manifestLeaf = await writeComparisonManifestBound(freshRoot, manifest, loaded.leaf);
    } catch (error) {
      if (attempt && !this.launch.live(cmp, cand, attempt)) throw error;
      // An unproven manifest makes the comparison retention-only at teardown.
      cmp.manifestWriteFailed = true;
    }
  }

  /** The comparison and candidate behind one terminal, or null. */
  promotionTarget(comparisonId: string, label: "A" | "B"): {
    root: string;
    sessionFile: string | null;
    terminalId: string | null;
    eventsDir: string;
    sourceRunId: string | null;
    state: WorldlineState;
  } | null {
    const cmp = this.comparisons.get(comparisonId);
    const cand = cmp?.candidates.get(label);
    if (!cmp || !cand) return null;
    return {
      root: cand.dir,
      sessionFile: cand.sessionFile,
      terminalId: cand.terminalId,
      eventsDir: cand.eventsDir,
      sourceRunId: cmp.sourceRunId,
      state: cand.state,
    };
  }

  /** The pair enters the promoting lifecycle state. */
  markPromoting(comparisonId: string, label: "A" | "B"): void {
    const cmp = this.comparisons.get(comparisonId);
    const cand = cmp?.candidates.get(label);
    if (!cmp || !cand) return;
    cand.state = "promoting";
    cand.version++;
    this.pushUpdate(cmp, cand);
  }

  private isPromoting(cmp: ComparisonState): boolean {
    for (const cand of cmp.candidates.values()) {
      if (cand.state === "promoting") return true;
    }
    return false;
  }

  /** Promotion finished: tear the pair down ("promoted") or release. */
  async finishPromotion(comparisonId: string, ok: boolean, error: string | null): Promise<void> {
    if (ok) {
      await this.teardown(comparisonId, "promoted", null);
    } else {
      // A rejected promotion leaves the pair usable (promote the other
      // candidate, verify, or discard); the error shows on the card.
      const cmp = this.comparisons.get(comparisonId);
      if (!cmp) return;
      for (const cand of cmp.candidates.values()) {
        if (cand.state !== "promoting") continue;
        cand.state = "ready";
        cand.error = error;
        cand.version++;
        this.pushUpdate(cmp, cand);
      }
    }
  }

  // ---------------------------------------------------------- evidence ----

  markEvidenceStale(comparisonId: string | undefined): EvidenceSummary | null {
    if (!comparisonId) return null;
    if (!this.comparisons.has(comparisonId) || this.closingComparisons.has(comparisonId)) return null;
    const summary = this.evidenceByComparison.get(comparisonId);
    if (!summary || summary.stale) return null;
    summary.stale = true;
    this.deps.onEvidenceUpdate(summary);
    return summary;
  }

  holdsEvidenceState(stateId: string): boolean {
    for (const summary of this.evidenceByComparison.values()) {
      for (const records of Object.values(summary.byCandidate)) {
        if (records.some((record) => record.stateId === stateId)) return true;
      }
    }
    return false;
  }

  measureEvidence(comparisonId: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.comparisons.has(comparisonId) || this.closingComparisons.has(comparisonId)) {
      return Promise.resolve({ ok: false, error: "comparison is no longer live" });
    }
    const attempt: EvidenceAttempt = {
      id: randomUUID(),
      comparisonId,
      controller: new AbortController(),
      promise: null,
    };
    this.evidenceAttempts.set(attempt.id, attempt);
    if (this.evidenceQueueDepth >= EVIDENCE_QUEUE_HIGH_WATER) {
      this.evidenceAttempts.delete(attempt.id);
      return Promise.resolve({ ok: false, error: "evidence queue is at its high-water mark; retry after pending work drains" });
    }
    this.evidenceQueueDepth += 1;
    const run = this.evidenceQueue.then(() => {
      if (attempt.controller.signal.aborted || this.closingComparisons.has(comparisonId)) {
        return { ok: false, error: "evidence was cancelled" };
      }
      return this.runEvidence(comparisonId, attempt);
    });
    const tracked = run.finally(() => {
      this.evidenceQueueDepth -= 1;
      if (this.evidenceAttempts.get(attempt.id) === attempt) this.evidenceAttempts.delete(attempt.id);
    });
    attempt.promise = tracked;
    this.evidenceQueue = tracked.catch(() => undefined);
    return tracked;
  }

  async drainEvidence(): Promise<void> {
    await this.evidenceQueue.catch(() => undefined);
  }

  /** Abort and await only the evidence workers owned by one comparison. */
  private async cancelEvidence(comparisonId: string): Promise<void> {
    while (true) {
      const attempts = [...this.evidenceAttempts.values()].filter((attempt) => attempt.comparisonId === comparisonId);
      if (attempts.length === 0) return;
      for (const attempt of attempts) attempt.controller.abort();
      await Promise.all(attempts.map((attempt) => attempt.promise?.catch(() => undefined) ?? Promise.resolve()));
    }
  }

  private async dropEvidence(comparisonId: string): Promise<void> {
    const summary = this.evidenceByComparison.get(comparisonId);
    this.evidenceByComparison.delete(comparisonId);
    if (summary) await this.releaseSummaryStates(summary);
  }

  private async releaseSummaryStates(summary: EvidenceSummary): Promise<void> {
    const states = new Set<string>();
    for (const records of Object.values(summary.byCandidate)) {
      for (const record of records) states.add(record.stateId);
    }
    for (const stateId of states) await this.deps.releaseState(stateId);
  }

  private evidenceAttemptLive(cmp: ComparisonState, attempt: EvidenceAttempt): boolean {
    return !attempt.controller.signal.aborted
      && this.comparisons.get(cmp.id) === cmp
      && cmp.phase !== "error"
      && !this.closingComparisons.has(cmp.id)
      && this.evidenceAttempts.get(attempt.id) === attempt;
  }

  private async runEvidence(comparisonId: string, attempt: EvidenceAttempt): Promise<{ ok: boolean; error?: string }> {
    if (!this.comparisons.has(comparisonId)) return { ok: false, error: "comparison not found" };
    const store = await this.deps.getStore();
    const cmp = this.comparisons.get(comparisonId);
    const baseStateId = cmp?.baseStateId ?? null;
    if (!cmp || !store || !baseStateId) return { ok: false, error: !cmp ? "comparison not found" : "recording is not available" };
    if (!this.evidenceAttemptLive(cmp, attempt)) return { ok: false, error: "evidence was cancelled" };
    const targets = new Map<"A" | "B", NonNullable<ReturnType<WorldlineManager["evidenceTarget"]>>>();
    const generations = new Map<"A" | "B", number>();
    const leases: Array<{ workspaceId: string; requesterId: string }> = [];
    const releaseLeases = (): void => {
      for (const lease of leases) this.deps.releaseWriteLease(lease.workspaceId, lease.requesterId);
    };
    for (const label of ["A", "B"] as const) {
      if (!this.evidenceAttemptLive(cmp, attempt)) {
        releaseLeases();
        return { ok: false, error: "evidence was cancelled" };
      }
      const target = this.evidenceTarget(comparisonId, label);
      if (!target) {
        releaseLeases();
        return { ok: false, error: "candidate not found" };
      }
      if ((target.terminalId && this.deps.terminalBusy(target.terminalId)) || target.state === "running" || target.state === "verifying") {
        releaseLeases();
        return { ok: false, error: `candidate ${label} is active` };
      }
      const workspace = await this.deps.workspaceAt(target.root);
      if (!this.evidenceAttemptLive(cmp, attempt)) {
        releaseLeases();
        return { ok: false, error: "evidence was cancelled" };
      }
      if (!workspace) {
        releaseLeases();
        return { ok: false, error: "candidate workspace not found" };
      }
      const requesterId = `evidence:${comparisonId}:${label}`;
      const lease = await this.deps.acquireWriteLease(workspace.id, requesterId, 2000);
      if (!this.evidenceAttemptLive(cmp, attempt)) {
        releaseLeases();
        return { ok: false, error: "evidence was cancelled" };
      }
      if (!lease.ok) {
        releaseLeases();
        return { ok: false, error: lease.error ?? "a candidate workspace is busy" };
      }
      leases.push({ workspaceId: workspace.id, requesterId });
      targets.set(label, target);
      generations.set(label, workspace.generation);
    }
    let tc: { command: string; args: string[]; label: string } | null;
    let bm: { command: string[]; unit: string; direction: "lower" | "higher"; samples: number; thresholdPct: number } | null;
    let evidenceHome: string | null = null;
    try {
      tc = await this.deps.detectTestFromState(store, baseStateId);
      bm = await this.deps.benchmarkConfigFrom(store, baseStateId);
      evidenceHome = await this.deps.createEvidenceHome();
      if (!this.evidenceAttemptLive(cmp, attempt)) {
        releaseLeases();
        if (evidenceHome) await this.deps.removeEvidenceHome(evidenceHome).catch(() => false);
        return { ok: false, error: "evidence was cancelled" };
      }
    } catch (err) {
      releaseLeases();
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!evidenceHome) {
      releaseLeases();
      return { ok: false, error: "evidence home is unavailable" };
    }
    const evidenceRoot = evidenceHome;
    const capturedStates = new Set<string>();
    const capturedTrees = new Map<string, string>();
    const deps: EvidenceDeps = {
      store,
      baseStateId,
      primaryRoot: this.deps.primaryRoot,
      mineFiles: new Set(this.deps.mineFiles()),
      captureHead: async (root, gitDir, parent) => {
        const state = await this.deps.captureHead(root, gitDir, parent);
        capturedStates.add(state.commit);
        capturedTrees.set(state.commit, state.tree);
        return state;
      },
      runSandboxed: (cand, command, timeoutMs, signal) => this.deps.runSandboxedEvidence(cand, command, timeoutMs, signal ?? attempt.controller.signal),
      baseTestCommand: () => tc,
      benchmarkConfig: () => bm,
      sourceFilesOf: (root) => this.deps.sourceFilesOf(root),
    };
    const engine = new EvidenceEngine(deps);
    const byCandidate: Record<"A" | "B", EvidenceRecord[]> = { A: [], B: [] };
    const mineReason: Record<"A" | "B", string | null> = { A: null, B: null };
    const retainedStates = new Set<string>();
    const expectedVersions = new Map<"A" | "B", number>();
    const cands: Record<"A" | "B", { root: string; profilePath: string; homeDir: string; tmpDir: string; shell: string; eventsDir: string; terminalId: string | null; profileBinding?: BoundPromotionDirectory; profileLeaf?: BoundPromotionExpectedLeaf }> = {
      A: { root: targets.get("A")!.root, profilePath: targets.get("A")!.profilePath, homeDir: evidenceRoot, tmpDir: join(evidenceRoot, "tmp", "A"), shell: "", eventsDir: targets.get("A")!.eventsDir, terminalId: targets.get("A")!.terminalId, profileBinding: targets.get("A")!.profileBinding, profileLeaf: targets.get("A")!.profileLeaf },
      B: { root: targets.get("B")!.root, profilePath: targets.get("B")!.profilePath, homeDir: evidenceRoot, tmpDir: join(evidenceRoot, "tmp", "B"), shell: "", eventsDir: targets.get("B")!.eventsDir, terminalId: targets.get("B")!.terminalId, profileBinding: targets.get("B")!.profileBinding, profileLeaf: targets.get("B")!.profileLeaf },
    };
    let result: { ok: boolean; error?: string };
    try {
      result = { ok: true };
      for (const label of ["A", "B"] as const) {
        const target = targets.get(label)!;
        byCandidate[label] = await engine.measure(label, cands[label]);
        if (!this.evidenceAttemptLive(cmp, attempt)) return { ok: false, error: "evidence was cancelled" };
        const finalState = await deps.captureHead(target.root, join(target.root, ".git"), null);
        if (!this.evidenceAttemptLive(cmp, attempt)) return { ok: false, error: "evidence was cancelled" };
        const workspace = await this.deps.workspaceAt(target.root);
        const current = this.evidenceVersion(comparisonId, label);
        if (!workspace || workspace.generation !== generations.get(label) || !current || current.version !== target.version) {
          result = { ok: false, error: `candidate ${label} changed during evidence` };
          break;
        }
        const head = byCandidate[label].find((record) => record.kind === "verify") ?? byCandidate[label][0];
        if (head && capturedTrees.get(head.stateId) !== finalState.tree) {
          result = { ok: false, error: `candidate ${label} changed during evidence` };
          break;
        }
        if (head) {
          if (!this.evidenceAttemptLive(cmp, attempt)) return { ok: false, error: "evidence was cancelled" };
          retainedStates.add(head.stateId);
          await this.setCandidateHead(comparisonId, label, head.stateId);
          if (!this.evidenceAttemptLive(cmp, attempt)) return { ok: false, error: "evidence was cancelled" };
          expectedVersions.set(label, this.evidenceVersion(comparisonId, label)?.version ?? target.version);
          mineReason[label] = await mineChangeReason(store, baseStateId, head.stateId, deps.primaryRoot, deps.mineFiles, (p) => realpath(p));
        } else {
          expectedVersions.set(label, target.version);
        }
      }
      if (result.ok) {
        if (!this.evidenceAttemptLive(cmp, attempt)) return { ok: false, error: "evidence was cancelled" };
        const benches = await engine.measureBenchmarks(cands, {
          A: byCandidate.A.find((r) => r.kind === "verify")?.stateId ?? byCandidate.A[0]?.stateId ?? "",
          B: byCandidate.B.find((r) => r.kind === "verify")?.stateId ?? byCandidate.B[0]?.stateId ?? "",
        });
        if (!this.evidenceAttemptLive(cmp, attempt)) return { ok: false, error: "evidence was cancelled" };
        byCandidate.A.push(benches.A);
        byCandidate.B.push(benches.B);
      }
      if (result.ok) {
        for (const label of ["A", "B"] as const) {
          const target = targets.get(label)!;
          const workspace = await this.deps.workspaceAt(target.root);
          const current = this.evidenceVersion(comparisonId, label);
          if (!workspace || workspace.generation !== generations.get(label) || !current || current.version !== expectedVersions.get(label)) {
            result = { ok: false, error: `candidate ${label} changed during evidence` };
            break;
          }
        }
      }
      if (!result.ok) return result;
      if (!this.evidenceAttemptLive(cmp, attempt)) return { ok: false, error: "evidence was cancelled" };
      const summary: EvidenceSummary = {
        comparisonId,
        ts: Date.now(),
        byCandidate,
        profiles: rankProfiles(byCandidate, mineReason, bm?.thresholdPct ?? 0.05),
        error: null,
        stale: false,
      };
      const previous = this.evidenceByComparison.get(comparisonId);
      this.evidenceByComparison.set(comparisonId, summary);
      if (previous) await this.releaseSummaryStates(previous);
      if (!this.evidenceAttemptLive(cmp, attempt)) return { ok: false, error: "evidence was cancelled" };
      this.deps.onEvidenceUpdate(summary);
      return result;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      for (const stateId of capturedStates) {
        if (!retainedStates.has(stateId)) await this.deps.releaseState(stateId);
      }
      releaseLeases();
      if (evidenceHome) await this.deps.removeEvidenceHome(evidenceHome).catch(() => false);
    }
  }

  // ---------------------------------------------------------- promote ----

  async promote(comparisonId: string, label: "A" | "B", force = false): Promise<{ ok: boolean; error?: string; confirm?: string; terminalId?: string }> {
    return withPromotionTransaction(() => this.promoteUnderTransaction(comparisonId, label, force));
  }

  private async promoteUnderTransaction(comparisonId: string, label: "A" | "B", force: boolean): Promise<{ ok: boolean; error?: string; confirm?: string; terminalId?: string }> {
    await this.ready;
    const target = this.promotionTarget(comparisonId, label);
    if (!target) return { ok: false, error: "candidate not found" };
    if (!target.sessionFile) return { ok: false, error: "the candidate has no session" };
    if (!["ready", "running", "settled"].includes(target.state)) {
      return { ok: false, error: `cannot promote from state ${target.state}` };
    }
    if (target.terminalId && this.deps.terminalBusy(target.terminalId)) return { ok: false, error: "the candidate agent is busy" };
    if (target.terminalId && this.deps.terminalVerifying(target.terminalId)) {
      return { ok: false, error: "the candidate is verifying" };
    }
    await this.deps.drainMineUpdates();
    const store = await this.deps.getStore();
    if (!store) return { ok: false, error: "recording is not available" };
    const primary = await this.deps.workspaceAt(this.deps.primaryRoot);
    if (!primary) return { ok: false, error: "no primary workspace" };
    const baseState = this.comparisons.get(comparisonId)?.baseStateId ?? null;
    if (!baseState) return { ok: false, error: "the source run base is missing" };
    const candWs = await this.deps.workspaceAt(target.root);
    const candGen = candWs?.generation ?? 0;
    const comparison = this.comparisons.get(comparisonId);
    if (!comparison) return { ok: false, error: "comparison not found" };
    if (comparison.engine !== "core") return { ok: false, error: "core is the only engine" };
    const promoteEngine = "core" as const;

    // The admission reservation is the cross-process boundary. It must be
    // acquired before creating promotion-journal (or any operation below it),
    // and it remains held through publish, rollback, or retained evidence.
    const journalAdmission = await this.acquirePromotionJournalAdmission();
    if (!journalAdmission.ok) return { ok: false, error: journalAdmission.error };
    try {

    // Bind all promotion roots before flushing/capturing or inspecting the
    // mutable trees.  These identities come from descriptors opened by Core,
    // never from a TypeScript lstat/realpath walk that an ancestor swap could
    // redirect.  Later native calls must continue to report a mismatch if
    // any of these roots is replaced.
    let primaryRootBinding: BoundPromotionDirectory;
    let journalRoot: BoundPromotionDirectory;
    let worldsRootPath: string;
    let installBinding: BoundPromotionDirectory;
    try {
      worldsRootPath = this.boundWorldsRootPath();
      const worldsIdentity = this.worldsRootBinding ?? await ensureBoundDirectory(worldsRootPath, "worlds root");
      primaryRootBinding = this.primaryRootBinding ?? await ensureBoundDirectory(this.deps.primaryRoot, "primary root", worldsIdentity);
      const journalIdentity = await boundPromotionPrepareDirectory({
        root: worldsRootPath,
        rootIdentity: promotionIdentityOf(worldsIdentity),
        components: ["promotion-journal"],
        createMissing: true,
      });
      if (!journalIdentity.identity) throw new Error("promotion journal root was not bound");
      journalRoot = {
        path: join(worldsRootPath, "promotion-journal"),
        dev: journalIdentity.identity.dev,
        ino: journalIdentity.identity.ino,
        capability: journalIdentity.identity.capability,
      };
      installBinding = await this.deps.primarySessionDir(this.deps.primaryRoot);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const opId = `promote-${randomUUID()}`;
    const requester = `promote:${opId}`;
    const journalDir = join(worldsRootPath, "promotion-journal", opId);
    const journal: Record<string, unknown> = {
      opId,
      comparisonId,
      label,
      stateR: baseState,
      primaryRoot: this.deps.primaryRoot,
      phase: "prepared",
      createdAt: Date.now(),
      paths: [],
      stagedSession: null,
      installedSession: null,
      installedSessionTemp: null,
      installedSessionManifest: null,
      installedSessionTempManifest: null,
      uncertainSessionArtifacts: [],
      rollbackTemps: [],
      engine: promoteEngine,
    };
    let journalBinding: PromotionJournalBinding | null = null;

    const leaseP = await this.deps.acquireWriteLease(primary.id, requester, 12000);
    if (!leaseP.ok) return { ok: false, error: leaseP.error ?? "the primary workspace is busy" };
    let candLease = true;
    if (candWs) {
      const l = await this.deps.acquireWriteLease(candWs.id, requester, 8000);
      candLease = l.ok;
    }
    if (!candLease) {
      this.deps.releaseWriteLease(primary.id, requester);
      return { ok: false, error: "the candidate workspace is busy" };
    }
    const releaseLeases = (): void => {
      this.deps.releaseWriteLease(primary.id, requester);
      if (candWs) this.deps.releaseWriteLease(candWs.id, requester);
    };
    let mergedParent = primary.lastStateCommit;
    const refreshMergedPrimary = async (): Promise<void> => {
      try {
        const mergedState = await store.capture(await gitHead(this.deps.primaryRoot), mergedParent);
        await this.deps.onCandidateState(this.deps.primaryRoot, mergedState.commit);
        mergedParent = mergedState.commit;
      } catch (error) {
        // Disk already has the merged bytes. A stale pre-apply parent would
        // let later incrementals poison the workspace lineage.
        await this.deps.onCandidateState(this.deps.primaryRoot, null);
        throw error;
      }
    };
    const removeJournal = async (): Promise<void> => {
      if (!journalBinding) return;
      // Cleanup failure never fails the promotion: the journal is retained
      // as evidence and counted by the next admission.
      await boundPromotionRemoveTree({
        root: journalBinding.root.path,
        rootIdentity: promotionIdentityOf(journalBinding.root),
        components: [journalBinding.name],
        parentIdentity: promotionIdentityOf(journalBinding.root),
        expectedIdentity: { dev: journalBinding.directory.dev, ino: journalBinding.directory.ino },
      }).catch((error) => console.warn(`[worldline] promotion evidence cleanup retained: ${error instanceof Error ? error.message : String(error)}`));
    };
    const fail = async (message: string): Promise<{ ok: false; error: string }> => {
      releaseLeases();
      await removeJournal();
      await this.finishPromotion(comparisonId, false, message);
      return { ok: false, error: message };
    };
    const askConfirm = async (message: string): Promise<{ ok: false; confirm: string }> => {
      releaseLeases();
      await removeJournal();
      await this.finishPromotion(comparisonId, false, null);
      return { ok: false, confirm: message };
    };

    try {
      const operation = await ensureBoundChildDirectory(journalRoot, opId, true);
      journalBinding = { root: journalRoot, directory: operation, name: opId, journalFile: null };
      await writePromotionJournal(journalBinding, journal);
      const flush = await this.deps.flushDirtyModels(requester, primary.id, 8000);
      if (!flush.ok) return fail("could not save editor changes");
      this.markPromoting(comparisonId, label);
      const candGitDir = await gitCommonDir(target.root);
      const [wState, pState] = await Promise.all([
        store.capture(await gitHead(target.root), baseState, {}, {}, { root: target.root, gitDir: candGitDir ?? target.root }),
        store.capture(await gitHead(this.deps.primaryRoot), primary.lastStateCommit ?? null),
      ]);
      mergedParent = pState.commit;
      await this.deps.onCandidateState(this.deps.primaryRoot, pState.commit);
      const primaryNow = await this.deps.workspaceAt(this.deps.primaryRoot);
      if (!primaryNow || primaryNow.generation !== leaseP.generation) return fail("the primary changed during promotion preflight");
      if (candWs && (await this.deps.workspaceAt(target.root))?.generation !== candGen) return fail("the candidate changed during promotion preflight");
      const top = await gitTopLevel(this.deps.primaryRoot);
      if (!top || !captureRootInRepo(await this.deps.canonicalPath(store.sourceRoot), await this.deps.canonicalPath(top))) {
        return fail("the source repository identity changed");
      }

      const changed = await store.diffTree(baseState, wState.commit);
      // Capture every currently-existing destination parent from a native
      // descriptor before any mutable pathname preflight.  Missing tails are
      // recorded as an expected absence and can only be materialized later by
      // Core with that exact missing index; a same-UID pre-creation is then a
      // conflict instead of an accepted replacement tree.
      const pPaths = await store.treePaths(pState.commit);
      const parentPlans = new Map<string, PromotionDirectoryPlan>();
      const parentPaths = new Set<string>();
      // Only touched parents: every effected write or delete below names a
      // candidate-changed path, so the full primary tree needs no probing.
      for (const rel of changed.map((entry) => entry.relPath)) {
        parentPaths.add(resolve(dirname(join(this.deps.primaryRoot, rel))));
      }
      for (const parentPath of parentPaths) {
        const plan = await probePromotionDirectory(primaryRootBinding, parentPath, "promotion parent");
        parentPlans.set(resolve(parentPath), plan);
      }
      for (const c of changed) {
        const abs = join(this.deps.primaryRoot, c.relPath);
        if (this.deps.mineFiles().has(await this.deps.canonicalPath(abs))) {
          return fail(`the candidate changes a file you own: ${c.relPath}`);
        }
        const link = await store.symlinkTarget(wState.commit, c.relPath);
        if (link) {
          try {
            if (this.deps.mineFiles().has(realpathSync(join(dirname(abs), link)))) {
              return fail(`the candidate aliases a file you own through a symlink: ${c.relPath}`);
            }
          } catch {
            /* A broken symlink cannot alias a Mine path. */
          }
        }
      }

      const merge = await store.merge3(wState.commit, pState.commit);
      if (!merge.ok || !merge.tree) {
        const reason = merge.reason ?? `the merge conflicts on: ${merge.conflicts.join(", ")}`;
        return fail(reason);
      }
      if (!force) {
        const summary = this.evidenceByComparison.get(comparisonId);
        const recs = summary?.byCandidate[label] ?? [];
        const verify = recs.find((r) => r.kind === "verify");
        const evidenceOk = verify?.status === "pass" && summary?.stale !== true;
        const ignored = await this.ignoredWrites(comparisonId, label);
        if (!evidenceOk) {
          const why = !verify ? "no evidence has been computed for this candidate" : summary?.stale ? "the evidence is stale (the candidate ran again)" : `the evidence is ${verify?.status}`;
          return askConfirm(`promote without current passing evidence? (${why})`);
        }
        if (ignored === null) {
          return askConfirm("could not enumerate excluded files — promote anyway?");
        }
        if (ignored.count > 0) {
          return askConfirm(`${ignored.count} ignored/generated file(s) (${(ignored.bytes / 1024).toFixed(0)} kB) will be excluded from the promotion`);
        }
      }

      const mergedBinding = await ensureBoundChildDirectory(journalBinding!.directory, "merged", true);
      const mergedDir = mergedBinding.path;
      await store.materialize(merge.tree, mergedDir, {
        boundRootIdentity: promotionIdentityOf(mergedBinding),
      });
      const promotionBudget = await createPromotionOperationBudget(mergedDir);
      const mergedPaths = await store.treePaths(merge.tree);
      // The journal covers the touched set only: candidate changes that
      // survive the merge, plus primary files the merge deletes. Untouched
      // files already equal the merged bytes; reinstalling them rewrites
      // every mtime and trips the path cap on large repos.
      const changedWriteRels = new Set(changed.filter((entry) => entry.status !== "deleted").map((entry) => entry.relPath));
      const writeRels = [...mergedPaths].filter((rel) => changedWriteRels.has(rel)).sort();
      const deleteRels = [...pPaths].filter((rel) => !mergedPaths.has(rel)).sort();
      // Fail fast before any before-image copy or journal growth: recovery
      // never accepts more paths than this.
      if (writeRels.length + deleteRels.length > 2000) throw new Error("the promotion touches too many paths");
      const beforeBinding = await ensureBoundChildDirectory(journalBinding!.directory, "before", true);
      const beforeDir = beforeBinding.path;
      const canonicalPrimaryRoot = await this.deps.canonicalPath(this.deps.primaryRoot);
      const paths: PromotionJournalPath[] = [];
      // Gathered records accumulate in memory; the journal persists at
      // bounded checkpoints. Every checkpoint holds complete crash-rollback
      // inputs: a record joins `paths` only after its before-image identity
      // is captured, and the failed record never joins at all.
      const checkpointJournal = async (): Promise<void> => {
        journal.paths = paths;
        await writePromotionJournal(journalBinding!, journal);
      };
      const maybeCheckpointJournal = async (): Promise<void> => {
        if (paths.length % PROMOTION_JOURNAL_CHECKPOINT_PATHS === 0) await checkpointJournal();
      };
      // Copy one before-image into journal evidence and attach its identity
      // to the record. Shared by the write and delete gather loops.
      const copyBeforeImage = async (abs: string, rel: string, beforeState: PromotionEntryState, record: PromotionJournalPath): Promise<void> => {
        const sourceParentPlan = parentPlans.get(resolve(dirname(abs)));
        if (!sourceParentPlan) throw new Error(`promotion before-image parent was not pre-bound: ${dirname(abs)}`);
        const sourceParent = await promotionParentIdentity(abs, canonicalPrimaryRoot, this.deps.canonicalPath, sourceParentPlan);
        const sourceExpected = await boundPromotionExpectedLeaf(abs, beforeState, `promotion before-image ${rel}`);
        const copied = await copyBoundBeforeImage(
          primaryRootBinding,
          promotionSourceComponents(rel),
          { path: sourceParent.path, dev: String(sourceParent.dev), ino: String(sourceParent.ino), capability: sourceParent.capability },
          journalBinding!.directory,
          ["before", ...promotionSourceComponents(rel)],
          sourceExpected,
        );
        record.beforeImageIdentity = copied.identity;
        if (copied.state.type !== "file") throw new Error(`before-image copy changed type at ${rel}`);
        record.beforeImageSize = copied.state.size;
      };
      try {
      for (const rel of writeRels) {
        const abs = await promotionDestination(this.deps.primaryRoot, canonicalPrimaryRoot, rel, this.deps.canonicalPath);
        const before = await readPromotionEntry(abs);
        const after = await readPromotionEntry(join(mergedDir, rel));
        if (!isRestorablePromotionState(before.state) || !isMaterializedPromotionState(after.state)) {
          throw new Error(`unsupported filesystem object in promotion: ${rel}`);
        }
        const record: PromotionJournalPath = {
          rel,
          kind: "write",
          beforeHash: promotionStateHash(before.state),
          afterHash: promotionStateHash(after.state),
          beforeExists: before.state.type !== "missing",
          beforeState: before.state,
          afterState: after.state,
        };
        if (before.state.type === "file") {
          reservePromotionOperationBytes(promotionBudget, before.size!, `before-image ${rel}`);
          await copyBeforeImage(abs, rel, before.state, record);
        }
        paths.push(record);
        await maybeCheckpointJournal();
      }
      for (const rel of deleteRels) {
        const abs = await promotionDestination(this.deps.primaryRoot, canonicalPrimaryRoot, rel, this.deps.canonicalPath);
        const before = await readPromotionEntry(abs);
        if (!isRestorablePromotionState(before.state)) throw new Error(`unsupported filesystem object in promotion: ${rel}`);
        const record: PromotionJournalPath = {
          rel,
          kind: "delete",
          beforeHash: promotionStateHash(before.state),
          afterHash: sha256Hex(Buffer.alloc(0)),
          beforeExists: before.state.type !== "missing",
          beforeState: before.state,
          afterState: { type: "missing" },
        };
        if (before.state.type === "file") {
          reservePromotionOperationBytes(promotionBudget, before.size!, `before-image ${rel}`);
          // A deletion is retired into journal-owned evidence during apply;
          // reserve that second file copy as well so the operation cap covers
          // both rollback input and preservation-first retention.
          reservePromotionOperationBytes(promotionBudget, before.size!, `retained delete ${rel}`);
          await copyBeforeImage(abs, rel, before.state, record);
        }
        paths.push(record);
        await maybeCheckpointJournal();
      }
      } catch (err) {
        // Persist the complete prefix for crash-rollback evidence, then let
        // the outer handler roll back and report the original failure.
        await checkpointJournal().catch((checkpointError) => console.warn(`[worldline] promotion error checkpoint retained: ${checkpointError instanceof Error ? checkpointError.message : String(checkpointError)}`));
        throw err;
      }
      // Gather-to-session phase transition: persist the tail past the last
      // periodic checkpoint.
      await checkpointJournal();
      const retainedBinding = paths.some((p) => p.kind === "delete" && p.beforeState!.type !== "missing")
        ? await ensureBoundChildDirectory(journalBinding!.directory, "retained", true)
        : null;

      const sessionBinding = await ensureBoundChildDirectory(journalBinding!.directory, "session", true);
      const sessionDir = sessionBinding.path;
      {
        if (!target.sessionFile) throw new Error("the candidate has no session");
        const staged = coreSessionFile(sessionDir, "staged");
        const fork = await this.forkCoreSession(comparison, {
          sourceSessionFile: target.sessionFile,
          destinationSessionFile: staged,
        });
        if (!fork.ok) {
          journal.uncertainSessionArtifacts = [{ path: fork.sessionFile, error: fork.error }];
          await writePromotionJournal(journalBinding!, journal);
          throw new Error(`could not stage the promoted session: commit uncertain at ${fork.sessionFile}: ${fork.error}`);
        }
        this.ensureComparisonLive(comparison);
        journal.stagedSession = staged;
      }
      await writePromotionJournal(journalBinding!, journal);

      for (const p of paths) {
        const abs = await promotionDestination(this.deps.primaryRoot, canonicalPrimaryRoot, p.rel, this.deps.canonicalPath);
        if (!promotionStatesEqual((await readPromotionEntry(abs)).state, p.beforeState!)) {
          return fail(`the primary changed at ${p.rel} during promotion`);
        }
      }
      if ((await this.deps.workspaceAt(this.deps.primaryRoot))?.generation !== leaseP.generation) {
        return fail("the primary changed during promotion apply");
      }
      // Mirror fence for the candidate: the agent writes past its lease, so a
      // running candidate that moved after capture must fail, not promote
      // torn bytes. A vanished workspace fails the same way.
      if (candWs && (await this.deps.workspaceAt(target.root))?.generation !== candGen) {
        return fail("the candidate changed during promotion apply");
      }

      const nativePrimaryRootIdentity = promotionIdentityOf(primaryRootBinding);
      const nativeMergedRootIdentity = promotionIdentityOf(mergedBinding);
      const nativeJournalRootIdentity = promotionIdentityOf(journalBinding!.directory);
      const nativeRetainedParentIdentity = retainedBinding
        ? promotionIdentityOf(retainedBinding)
        : null;
      journal.phase = "applying";
      await writePromotionJournal(journalBinding!, journal);
      this.deps.onPromotionApply(paths.map((p) => p.rel));
      try {
        for (const p of paths) {
          const staged = join(mergedDir, p.rel);
          // The native install re-reads and hashes the staged descriptor. A
          // pathname fsync here would reopen a potentially swapped ancestor.
          let abs = await promotionDestination(this.deps.primaryRoot, canonicalPrimaryRoot, p.rel, this.deps.canonicalPath);
          if (p.kind === "delete" && p.beforeState!.type === "missing") continue;
          const destinationParentPath = dirname(abs);
          const destinationPlan = parentPlans.get(resolve(destinationParentPath));
          if (!destinationPlan) throw new Error(`promotion destination parent was not pre-bound: ${destinationParentPath}`);
          const destinationParent = p.kind === "write"
            ? await materializePromotionDirectoryPlan(primaryRootBinding, destinationPlan, "promotion destination parent")
            : await promotionParentIdentity(abs, canonicalPrimaryRoot, this.deps.canonicalPath, destinationPlan).then((value) => ({ path: value.path, dev: String(value.dev), ino: String(value.ino), capability: value.capability }));
          const parentIdentity = promotionIdentityOf(destinationParent);
          if (p.kind === "delete") {
            const retainedName = basename(p.retainedName ?? `.termina-promotion-retained-${sha256Hex(Buffer.from(`${opId}:${p.rel}`)).slice(0, 24)}.tmp`);
            // Retained names accumulate in memory and ride on the applied-phase
            // write below: crash recovery re-derives an unpersisted name
            // deterministically from opId and rel.
            p.retainedName = retainedName;
            const result = await boundPromotionTransition({
              primaryRoot: this.deps.primaryRoot,
              primaryRootIdentity: nativePrimaryRootIdentity,
              destinationComponents: promotionDestinationComponents(this.deps.primaryRoot, destinationParent.path, p.rel),
              parentIdentity,
              transition: {
                kind: "retire",
                retainedName,
                retainedRoot: journalBinding!.directory.path,
                retainedRootIdentity: nativeJournalRootIdentity,
                retainedComponents: ["retained", retainedName],
                retainedParentIdentity: nativeRetainedParentIdentity!,
                expectedDestination: await boundPromotionExpectedLeaf(abs, p.beforeState!, `promotion destination ${p.rel}`),
              },
            });
            if (result.outcome !== "applied" || !result.durable) throw new Error(result.error ?? `promotion retire conflict at ${p.rel}`);
          } else {
            const sourceParent = dirname(staged);
            const sourceParentPlan = await probePromotionDirectory(mergedBinding, sourceParent, "promotion merged parent");
            if (!sourceParentPlan.identity) throw new Error(`promotion merged parent is missing: ${sourceParent}`);
            const sourceParentIdentity = sourceParentPlan.identity;
            const expectedDestination = p.beforeState!.type === "missing"
              ? { state: { type: "missing" as const } }
              : await boundPromotionExpectedLeaf(abs, p.beforeState!, `promotion destination ${p.rel}`);
            const result = await boundPromotionTransition({
              primaryRoot: this.deps.primaryRoot,
              primaryRootIdentity: nativePrimaryRootIdentity,
              destinationComponents: promotionDestinationComponents(this.deps.primaryRoot, destinationParent.path, p.rel),
              parentIdentity,
              transition: {
                kind: "install",
                sourceRoot: mergedDir,
                sourceRootIdentity: nativeMergedRootIdentity,
                sourceComponents: promotionSourceComponents(p.rel),
                sourceParentIdentity,
                expectedSource: await boundPromotionExpectedLeaf(staged, p.afterState!, `staged promotion ${p.rel}`),
                expectedDestination,
              },
            });
            if (result.outcome !== "applied" || !result.durable) throw new Error(result.error ?? `promotion install conflict at ${p.rel}`);
          }
        }
      } finally {
        this.deps.onPromotionApply(null);
      }
      journal.phase = "applied";
      await writePromotionJournal(journalBinding!, journal);

      let installed: string;
      {
        const sessionId = `core-${randomUUID()}`;
        const stagedBundle = join(sessionDir, sessionId);
        installed = coreSessionFile(installBinding.path, sessionId);
        journal.installedSession = installed;
        journal.installedSessionManifest = { status: "planned", path: dirname(dirname(installed)) };
        await writePromotionJournal(journalBinding!, journal);
        const fork = await this.forkCoreSession(comparison, {
          sourceSessionFile: String(journal.stagedSession),
          destinationSessionFile: coreSessionFile(sessionDir, sessionId),
        });
        if (!fork.ok) {
          journal.uncertainSessionArtifacts = [{ path: fork.sessionFile, error: fork.error }];
          await writePromotionJournal(journalBinding!, journal);
          throw new Error(`could not install the promoted session: commit uncertain at ${fork.sessionFile}: ${fork.error}`);
        }
        this.ensureComparisonLive(comparison);
        const bundleInfo = await lstatPath(stagedBundle, { bigint: true });
        if (!bundleInfo.isDirectory() || bundleInfo.isSymbolicLink()) throw new Error(`staged core session is not a directory: ${stagedBundle}`);
        const moved = await boundPromotionInstallDirectory({
          sourceRoot: sessionBinding.path,
          sourceRootIdentity: promotionIdentityOf(sessionBinding),
          sourceComponents: [sessionId],
          sourceParentIdentity: promotionIdentityOf(sessionBinding),
          expectedSource: {
            identity: { dev: String(bundleInfo.dev), ino: String(bundleInfo.ino) },
            mode: Number(bundleInfo.mode & 0o777n),
          },
          destinationRoot: installBinding.path,
          destinationRootIdentity: promotionIdentityOf(installBinding),
          destinationComponents: [sessionId],
          destinationParentIdentity: promotionIdentityOf(installBinding),
        });
        if (moved.outcome !== "applied" || !moved.durable) throw new Error(moved.error ?? "could not install the promoted core session bundle");
        const bundleDir = parseSessionBundlePath(installed)?.bundleDir ?? dirname(installed);
        journal.installedSessionManifest = await createPromotionArtifactManifest(bundleDir);
        await writePromotionJournal(journalBinding!, journal);
      }
      journal.phase = "done";
      await writePromotionJournal(journalBinding!, journal);

      const opened = await this.deps.installPromoted({
        paths,
        beforeDir,
        installedSession: installed,
        primaryRoot: this.deps.primaryRoot,
        primaryWorkspaceId: primary.id,
        comparisonId,
        label,
        engine: promoteEngine,
      });
      await this.finishPromotion(comparisonId, true, null);
      try {
        await refreshMergedPrimary();
      } catch (refreshError) {
        const refreshMessage = refreshError instanceof Error ? refreshError.message : String(refreshError);
        releaseLeases();
        await removeJournal();
        return {
          ok: false,
          error: `the source was promoted, but the workspace snapshot was not refreshed: ${refreshMessage}`,
          terminalId: opened.terminalId,
        };
      }
      releaseLeases();
      await removeJournal();
      return { ok: true, terminalId: opened.terminalId };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (String(journal.phase) === "done") {
        // The primary already has the merged bytes and the session file.
        let snapshotError: string | null = null;
        try {
          await refreshMergedPrimary();
        } catch (refreshError) {
          snapshotError = refreshError instanceof Error ? refreshError.message : String(refreshError);
        }
        releaseLeases();
        await this.finishPromotion(comparisonId, true, null);
        await removeJournal();
        const suffix = snapshotError
          ? ` the workspace snapshot was not refreshed: ${snapshotError}`
          : ` the new session did not open: ${message}`;
        return { ok: false, error: `the source was promoted, but${suffix}` };
      }
      let rolledBack = false;
      try {
        rolledBack = await rollbackPromotion(journalDir, journal, this.deps.primaryRoot, this.deps.canonicalPath, journalBinding ?? undefined, primaryRootBinding);
        // Session artifacts are intentionally retained on a failed promotion.
        // A journal manifest is recovery evidence, not proof that a currently
        // matching agent session still belongs to this operation. In
        // particular, never delete a replacement at a predictable session
        // name merely because the in-memory journal once described it.
      } catch (rollbackError) {
        console.warn(`[worldline] promotion rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
      }
      releaseLeases();
      // A verified rollback before any session artifact left the journal
      // leaves nothing to recover: drop it like fail() does, or every such
      // failure holds an admission slot forever.
      const sessionUntouched = journal.installedSession === null
        && Array.isArray(journal.uncertainSessionArtifacts) && journal.uncertainSessionArtifacts.length === 0;
      if (rolledBack && sessionUntouched) await removeJournal();
      // Rollback never overwrites a file that changed since the apply, so a
      // conflict leaves part of the promotion on disk: say so and where.
      const error = rolledBack
        ? message
        : `${message}; the rollback left files that changed during the promotion as they are — evidence kept at ${journalDir}`;
      await this.finishPromotion(comparisonId, false, error);
      return { ok: false, error };
    }
    } finally {
      await journalAdmission.lease.release().catch(() => undefined);
    }
  }

  // ------------------------------------------------------- fork any moment ----

  async createIndependentSession(opts: IndependentSessionOptions): Promise<{ ok: boolean; terminalId?: string; error?: string }> {
    await this.ready;
    opts.assertCurrent?.();
    return createIndependentSession({
      deps: this.deps,
      acquireAdmission: () => this.acquireUncertainComparisonAdmission(),
      construct: (spec) => this.constructComparison(spec),
      buildTemplate: (cmp, store, state) => this.buildTemplateFromState(cmp, store, state),
      clone: (cmp) => this.cloneCandidates(cmp),
      support: (cmp) => this.createSupportDirs(cmp),
      resources: (cmp) => this.copyCoreResources(cmp),
      ensureLive: (cmp) => this.ensureComparisonLive(cmp),
      forkSession: async (cmp, sourceSessionFile, destinationSessionFile) => {
        const result = await this.forkCoreSession(cmp, { sourceSessionFile, destinationSessionFile });
        if (!result.ok) throw new Error(await this.recordUncertainSession(cmp, result.sessionFile, result.error));
      },
      start: async (cmp, state) => {
        const cand = cmp.candidates.get("A")!;
        opts.assertCurrent?.();
        await this.writeControl(cand, opts.initialTask === undefined
          ? { opId: randomUUID(), action: "none" }
          : { opId: randomUUID(), action: "structured", content: [{ type: "text", text: opts.initialTask }] });
        opts.assertCurrent?.();
        await this.launch.launchCandidate(cmp, cand, state, {
          assertCurrent: opts.assertCurrent,
          beforeSpawn: (id) => opts.beforeSpawn?.(id, { comparisonId: cmp.id, label: cand.label }),
        });
      },
      teardown: (id, error) => this.teardown(id, "error", error),
    }, opts);
  }

  /** Restore user sessions through the same candidate reopen handshake. */
  async restoreIndependentSessions(): Promise<void> {
    // A failed bootstrap already fails worldline reads closed. The project
    // itself still opens; its terminals are live by now.
    if (!(await this.ready.then(() => true, () => false))) return;
    for (const cmp of this.comparisons.values()) {
      if (cmp.sourceRunId !== null || cmp.phase === "error") continue;
      const result = await this.openTerminal(cmp.id, "A");
      if (!result.ok) console.warn(`[worldlines] session retained: ${result.error}`);
    }
  }

  /**
   * Fork one candidate from a timeline moment (WORLDLINES §6): the exact
   * captured source state and the session branched at the dot's entry.
   * A nested moment uses the candidate session and the root run start as
   * the promotion lineage base.
   */
  async forkPoint(terminalId: string, moment: TimelineEvent | null): Promise<{ ok: boolean; comparisonId?: string; error?: string }> {
    await this.ready;
    if (!moment) return { ok: false, error: "timeline moment not found" };
    if (!moment.stateId || !moment.entryId || moment.evicted) {
      return { ok: false, error: moment.evicted ? "this moment's source state was evicted" : "this moment is not forkable" };
    }
    const nested = this.candidateContextOf(terminalId);
    const covering = this.runCovering(terminalId, moment.ts);
    const rootRun = nested?.sourceRunId ? this.runOf(nested.sourceRunId) : covering;
    const sessionFile = nested?.sessionFile ?? covering?.sessionFile;
    if (!rootRun) return { ok: false, error: "the source run is unavailable" };
    if (!sessionFile) return { ok: false, error: "the run session is unavailable" };
    if (!isCoreRun(rootRun)) return { ok: false, error: "core is the only engine" };
    const opts = {
      terminalId,
      stateId: moment.stateId,
      entryId: moment.entryId,
      model: moment.model ?? rootRun.model,
      thinkingLevel: rootRun.thinkingLevel,
      sessionFile,
      sourceRunId: rootRun.id,
      baseStateId: nested?.baseStateId ?? rootRun.startStateId,
    };
    const source = await admitWorldlineForkSource(this.deps, rootRun.trustHashes);
    if (!source.ok) return source;
    const { store } = source;
    const uncertaintyAdmission = await this.acquireUncertainComparisonAdmission();
    if (!uncertaintyAdmission.ok) return { ok: false, error: uncertaintyAdmission.error };
    const admissionLease = uncertaintyAdmission.lease;
    // Inside the admission gate: the owner serializes creators, so this sees
    // every materialized rival instead of racing it.
    if (this.liveWorldlineCount() + 1 > 3) {
      admissionLease.release();
      return { ok: false, error: "the live worldline budget is exhausted" };
    }
    let cmp: ComparisonState;
    try {
      cmp = await this.constructComparison({
        sourceRunId: opts.sourceRunId,
        sourceGitDir: store.sourceGitDir,
        baseStateId: opts.baseStateId ?? null,
        model: opts.model,
        thinkingLevel: opts.thinkingLevel,
        expectedCandidates: 1,
        candidates: [{ label: "A", role: "moment" }],
        admissionLease,
      });
    } catch (error) {
      admissionLease.release();
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const cand = cmp.candidates.get("A")!;
    cand.headStateId = opts.stateId;
    try {
      // The template IS the moment state: build it, then clone one candidate.
      await this.buildTemplateFromState(cmp, store, opts.stateId);
      await this.cloneCandidates(cmp);
      // The session branches at the dot's entry: later entries stay out.
      await this.createSupportDirs(cmp);
      {
        const through = requireStorageSeq(opts.entryId, "this moment has no session address");
        const dest = coreSessionFile(cand.sessionDir, "session");
        const fork = await this.forkCoreSession(cmp, {
          sourceSessionFile: opts.sessionFile,
          destinationSessionFile: dest,
          throughSeq: through,
        });
        if (!fork.ok) {
          const uncertain = await this.recordUncertainSession(cmp, fork.sessionFile, fork.error);
          throw new Error(`could not fork the moment session: ${uncertain}`);
        }
        this.ensureComparisonLive(cmp);
        cand.sessionFile = dest;
        await this.copyCoreResources(cmp);
      }
      this.ensureComparisonLive(cmp);
      // A moment candidate starts with no prompt: the user continues it. It
      // inherits the captured model and thinking level of that moment
      // through the candidate env.
      await this.writeControl(cand, { opId: randomUUID(), action: "none" });
      await this.launch.launchCandidate(cmp, cand, opts.stateId);
      cmp.phase = "running";
      return { ok: true, comparisonId: cmp.id };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[worldlines] fork-point pipeline failed: ${(err as Error).stack ?? message}`);
      await this.teardown(cmp.id, "error", message);
      return { ok: false, error: message };
    } finally {
      admissionLease.release();
    }
  }

  // ------------------------------------------------------- session ready ----

  /** The bridge consumed its startup control. */
  onSessionReady(terminalId: string, ok: boolean, error: string | null, event: CandidateReadyEvent = {}): void {
    this.launch.onSessionReady(terminalId, ok, error, event);
  }

  /** A candidate terminal exited. */
  terminalExited(terminalId: string): void {
    const hit = this.launch.terminalToComparison.get(terminalId);
    if (!hit) return;
    const cmp = this.comparisons.get(hit.comparisonId);
    const cand = cmp?.candidates.get(hit.label);
    if (!cmp || !cand) return;
    if (this.launch.consumeTerminalExit(cmp, cand, terminalId)) return;
    if (cand.state === "ready" || cand.state === "running") {
      cand.state = "settled";
      cand.version++;
      this.pushUpdate(cmp, cand);
    }
  }

  // ------------------------------------------------------------- control ----

  /** Abort pair creation; all-or-nothing cleanup. */
  async cancel(comparisonId: string): Promise<{ ok: boolean; error?: string }> {
    const cmp = this.comparisons.get(comparisonId);
    if (!cmp) return { ok: false, error: "comparison not found" };
    if (this.isPromoting(cmp)) return { ok: false, error: "a promotion is in progress" };
    await this.teardown(comparisonId, "cancelled", null);
    return { ok: true };
  }

  /** Discard a live comparison and remove every app-owned resource. */
  async discard(comparisonId: string): Promise<{ ok: boolean; error?: string }> {
    const cmp = this.comparisons.get(comparisonId);
    if (!cmp) return { ok: false, error: "comparison not found" };
    if (this.isPromoting(cmp)) return { ok: false, error: "a promotion is in progress" };
    await this.teardown(comparisonId, "discarded", null, true);
    return { ok: true };
  }

  /** Attach a live candidate terminal, or reopen one whose PTY is gone. */
  async openTerminal(comparisonId: string, label: "A" | "B"): Promise<{ ok: boolean; error?: string; terminalId?: string }> {
    return this.launch.openTerminal(comparisonId, label);
  }

  /** Mark the whole comparison failed and clean up. */
  private async teardown(comparisonId: string, state: WorldlineState, error: string | null, removeUncertain = false): Promise<void> {
    const cmp = this.comparisons.get(comparisonId);
    if (!cmp) return;
    if (removeUncertain) cmp.removeUncertainRequested = true;
    if (cmp.teardownPromise) {
      await cmp.teardownPromise;
      return;
    }
    cmp.phase = "error";
    cmp.error = error;
    this.launch.cancelPending(comparisonId, error ?? `comparison ${state}`);
    this.closingComparisons.add(comparisonId);
    const teardown = (async (): Promise<void> => {
      // Close admission before aborting. Every request already handed to the
      // shared worker is cancelled and drained before its directory is even
      // considered for deletion. Candidate startup has the same exact
      // attempt fence, including a late process-start identity callback.
      await this.launch.cancelLaunches(comparisonId);
      await this.cancelEvidence(comparisonId);
      await this.cancelSessionForks(comparisonId);
      await Promise.all([...cmp.candidates.values()].map((cand) => cand.headCommit.catch(() => undefined)));
      if (this.comparisons.get(comparisonId) !== cmp) return;

      // 1. Mark both candidates and push the final update.
      for (const cand of cmp.candidates.values()) {
        if (cand.state === "discarded") continue;
        cand.state = state;
        cand.error = error;
        cand.version++;
        this.pushUpdate(cmp, cand);
      }
      // 2. Terminate the exact candidate terminals/process groups. The main
      // owner is the safe fallback when a process-start proof is unavailable.
      await Promise.all([...cmp.candidates.values()].map((cand) =>
        this.launch.terminateCandidateProcess(cand.terminalId, cand.pid, cand.lstart),
      ));

      // 3. Recompute after the drain: a worker may have reported an
      // uncertain commit while cancellation was in flight. A manifest write
      // failure is itself evidence that deletion cannot be proven safe.
      const retainIndependent = cmp.sourceRunId === null && state !== "discarded" && state !== "promoted";
      const retainUncertainArtifacts = retainIndependent || (cmp.uncertainSessionArtifacts.length > 0 || cmp.manifestWriteFailed) && !cmp.removeUncertainRequested;
      let removed = false;
      if (!retainUncertainArtifacts) {
        removed = await this.removeOwnedDir(cmp.dir, cmp.clonedRuntimePaths).catch((cleanupError) => {
          console.warn(`[worldlines] comparison cleanup retained: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
          return false;
        });
      }
      if (retainUncertainArtifacts || !removed) {
        // A later explicit discard may start a second, already-closed drain.
        cmp.teardownPromise = null;
        return;
      }
      // 4. Release the bookkeeping.
      this.launch.clearRoutes(comparisonId);
      this.comparisons.delete(comparisonId);
      this.closingComparisons.delete(comparisonId);
      await this.dropEvidence(comparisonId);
      this.deps.onRemoved(comparisonId);
    })();
    cmp.teardownPromise = teardown;
    await teardown;
  }

  /** Remove a worlds dir only when it is app-owned and canonical. */
  private async removeOwnedDir(dir: string, clonedRuntimePaths: readonly string[] = []): Promise<boolean> {
    // All mutation must stay below the descriptor-bound physical root. The
    // configured pathname can be replaced after startup; resolving it here
    // would let cleanup inspect or mutate an unrelated replacement tree.
    const worldsRoot = this.boundWorldsRootPath();
    const target = resolve(dir);
    let requestedTarget;
    try {
      requestedTarget = await lstatPath(target, { bigint: true });
    } catch {
      return false;
    }
    if (!requestedTarget.isDirectory() || requestedTarget.isSymbolicLink()) return false;
    let canonicalRoot: string;
    let canonicalTarget: string;
    try {
      [canonicalRoot, canonicalTarget] = await Promise.all([realpath(worldsRoot), realpath(target)]);
    } catch {
      return false;
    }
    if (!isInside(canonicalRoot, canonicalTarget)) return false;
    const rel = relative(canonicalRoot, canonicalTarget);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
    const components = rel.split(/[\\/]+/).filter(Boolean);
    if (components.length === 0 || components.some((component) => component === "." || component === ".." || component.includes("\0"))) return false;
    const parentPath = dirname(canonicalTarget);
    if (!isInside(canonicalRoot, parentPath)) return false;
    let rootInfo;
    let parentInfo;
    let targetInfo;
    let markerInfo;
    try {
      rootInfo = await lstatPath(canonicalRoot, { bigint: true });
      parentInfo = await lstatPath(parentPath, { bigint: true });
      targetInfo = await lstatPath(canonicalTarget, { bigint: true });
      markerInfo = await lstatPath(join(canonicalTarget, MARKER), { bigint: true });
    } catch {
      return false;
    }
    if (
      !rootInfo.isDirectory() || rootInfo.isSymbolicLink()
      || !parentInfo.isDirectory() || parentInfo.isSymbolicLink()
      || !targetInfo.isDirectory() || targetInfo.isSymbolicLink()
      || !markerInfo.isFile() || markerInfo.isSymbolicLink()
    ) return false;
    const boundRoot = this.worldsRootBinding;
    if (!boundRoot || resolve(boundRoot.path) !== resolve(canonicalRoot)) return false;
    for (const rel of clonedRuntimePaths) {
      const relParts = rel.split("/").filter(Boolean);
      if (relParts.length === 0) continue;
      for (const area of ["template", "A", "B"]) {
        await boundPromotionUnlinkRuntime({
          root: canonicalRoot,
          rootIdentity: promotionIdentityOf(boundRoot),
          components: [...components, area, ...relParts],
        }).catch(() => undefined);
      }
    }
    await boundPromotionRemoveTree({
      root: canonicalRoot,
      rootIdentity: promotionIdentityOf(boundRoot),
      components,
      parentIdentity: { dev: String(parentInfo.dev), ino: String(parentInfo.ino) },
      expectedIdentity: { dev: String(targetInfo.dev), ino: String(targetInfo.ino) },
    });
    return true;
  }

  /** Rehydrate retained uncertain evidence so an operator can explicitly discard it after restart. */
  private rehydrateUncertainComparison(manifest: ComparisonManifest, dir: string): void {
    if (this.comparisons.has(manifest.id)) return;
    const origin = manifest.session;
    const candidates = new Map<"A" | "B", CandidateState>();
    for (const label of ["A", "B"] as const) {
      const recorded = manifest.candidates[label];
      if (!recorded) continue;
      const fallbackDir = join(dir, label);
      const fallbackSupport = join(dir, `${label}-support`);
      const recordedDir = resolve(recorded.paths[0] ?? fallbackDir);
      const recordedSupport = resolve(recorded.paths[1] ?? fallbackSupport);
      const candidateDir = isInside(dir, recordedDir) ? recordedDir : fallbackDir;
      const supportDir = isInside(dir, recordedSupport) ? recordedSupport : fallbackSupport;
      candidates.set(label, {
        label,
        role: origin ? "session" : manifest.expectedCandidates === 1 ? "moment" : label === "A" ? "reference" : "alternative",
        dir: candidateDir,
        supportDir,
        homeDir: join(supportDir, "home"),
        sessionDir: join(supportDir, "sessions"),
        eventsDir: join(supportDir, "events"),
        tmpDir: join(supportDir, "tmp"),
        cacheDir: join(supportDir, "cache"),
        profilePath: join(dir, "profiles", `${label}.sb`),
        // An uncertain destination is deliberately not a valid session path.
        sessionFile: null,
        comparisonBaseStateId: origin?.baseStateId ?? null,
        promotionBaseStateId: origin?.baseStateId ?? null,
        headStateId: null,
        headCommit: Promise.resolve(),
        terminalId: null,
        pid: recorded.pid,
        lstart: recorded.lstart,
        state: "error",
        version: 1,
        error: manifest.uncertainSessionArtifacts[0]?.error ?? "retained uncertain comparison",
      });
    }
    const cmp: ComparisonState = {
      id: manifest.id,
      dir,
      templateDir: join(dir, "template"),
      sourceRunId: manifest.sourceRunId,
      sourceSessionFile: origin?.sourceSessionFile,
      primaryStateId: origin?.primaryStateId,
      sourceGitDir: origin?.sourceGitDir ?? this.deps.primaryRoot,
      primaryRoot: this.deps.primaryRoot,
      baseCommit: null,
      baseStateId: origin?.baseStateId ?? null,
      model: origin?.model ?? null,
      thinkingLevel: origin?.thinkingLevel ?? null,
      engine: "core",
      expectedCandidates: manifest.expectedCandidates,
      uncertainSessionArtifacts: [...manifest.uncertainSessionArtifacts],
      manifestWriteFailed: false,
      teardownPromise: null,
      removeUncertainRequested: false,
      clonedRuntimePaths: manifest.clonedRuntimePaths ? [...manifest.clonedRuntimePaths] : [],
      clonedRuntimeCowPaths: [],
      createdAt: manifest.createdAt,
      candidates,
      phase: "error",
      error: manifest.uncertainSessionArtifacts[0]?.error ?? "retained uncertain comparison",
    };
    this.comparisons.set(cmp.id, cmp);
  }

  private pushUpdate(cmp: ComparisonState, cand: CandidateState): void {
    this.deps.onUpdate(this.summaryOf(cmp, cand));
  }

  private liveWorldlineCount(): number {
    let n = 0;
    for (const cmp of this.comparisons.values()) {
      // User sessions are not experiments and have no candidate-count quota.
      // A draining experiment keeps its slots until teardown finishes.
      if (cmp.sourceRunId !== null && (cmp.phase === "running" || cmp.phase === "creating" || cmp.teardownPromise !== null)) n += cmp.candidates.size;
    }
    return n;
  }

  // ------------------------------------------------------- stale sweep ----

  /** After a crash, terminate stale candidate groups and remove their dirs. */
  private async sweepStale(): Promise<void> {
    const worldsRoot = this.boundWorldsRootPath();
    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(worldsRoot);
    } catch {
      return;
    }
    let entries: string[];
    try {
      entries = await boundedWorldlineEntries({
        path: worldsRoot,
        limit: MAX_UNCERTAIN_COMPARISON_ROOT_ENTRIES,
        message: `worldline root contains too many entries (${MAX_UNCERTAIN_COMPARISON_ROOT_ENTRIES}); resolve retained recovery evidence before retrying`,
        workBudget: MAX_UNCERTAIN_SCAN_WORK_BYTES,
      });
    } catch {
      return;
    }
    let adjacentBytes = 0n;
    for (const name of entries) {
      const dir = join(worldsRoot, name);
      let adjacentInfo: BigIntStats;
      try {
        adjacentInfo = await lstatPath(dir, { bigint: true });
      } catch {
        continue;
      }
      adjacentBytes += BigInt(Buffer.byteLength(name, "utf8")) + adjacentInfo.size;
      if (adjacentBytes > BigInt(MAX_STALE_SWEEP_BYTES)) return;
      let canonicalDir: string;
      try {
        canonicalDir = await realpath(dir);
      } catch {
        continue;
      }
      if (!isInside(canonicalRoot, canonicalDir) || !existsSync(join(canonicalDir, MARKER))) continue;
      let manifest: ComparisonManifest | null = null;
      try {
        const manifestPath = join(canonicalDir, "manifest.json");
        const manifestInfo = await lstatPath(manifestPath, { bigint: true });
        if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink() || manifestInfo.size > BigInt(MAX_WORLDLINE_FILE_BYTES)) {
          console.warn(`[worldlines] unproven comparison manifest retained: ${canonicalDir}`);
          continue;
        }
        adjacentBytes += manifestInfo.size;
        if (adjacentBytes > BigInt(MAX_STALE_SWEEP_BYTES)) return;
        manifest = parseComparisonManifest(JSON.parse(await readFile(manifestPath, "utf8")));
      } catch {
        manifest = null;
      }
      if (!manifest) {
        console.warn(`[worldlines] unproven comparison manifest retained: ${canonicalDir}`);
        continue;
      }
      for (const candidate of Object.values(manifest.candidates)) {
        // Post-crash orphans get the same TERM grace as live teardown, so a
        // clean shutdown can still write its settled markers.
        await this.launch.terminateCandidateProcess(null, candidate.pid, candidate.lstart);
      }
      if (manifest.session) continue;
      if (manifest.status === "uncertain") {
        // Keep the comparison addressable after restart. It is intentionally
        // rehydrated as phase:error with no valid session paths; only explicit
        // discard may remove the retained directory and its evidence.
        this.rehydrateUncertainComparison(manifest, canonicalDir);
        continue;
      }
      if (manifest.status !== "complete" || manifest.uncertainSessionArtifacts.length > 0) continue;
      await this.removeOwnedDir(canonicalDir, manifest.clonedRuntimePaths).catch(() => undefined);
    }
  }

  private recoveryUnproven = true;

  retainsSnapshotStore(): boolean {
    return this.recoveryUnproven || [...this.comparisons.values()].some((cmp) => cmp.sourceRunId === null);
  }

  async openMigratedSession(sourceSessionFile: string): Promise<{ ok: boolean; terminalId?: string; error?: string } | null> {
    // Without bootstrap the session may live in a candidate: never treat it as unmigrated.
    if (!(await this.ready.then(() => true, () => false))) throw new WorldlinesUnavailableError(this.readyError!);
    const cmp = [...this.comparisons.values()].find((c) => c.sourceRunId === null && c.sourceSessionFile === sourceSessionFile);
    return cmp ? this.openTerminal(cmp.id, "A") : null;
  }

  /** Discard every live comparison. */
  async dispose(): Promise<void> {
    this.sessionForkClosing = true;
    for (const fork of this.sessionForks) fork.controller.abort();
    await this.ready;
    await this.drainSessionForks();
    const primaryState = [...this.comparisons.values()].some((cmp) => cmp.sourceRunId === null)
      ? await this.deps.capturePrimary().catch(() => null) : null;
    await Promise.all([...this.comparisons.values()].map(async (cmp) => {
      const cand = cmp.candidates.get("A");
      if (cmp.sourceRunId !== null || !cand) {
        await this.teardown(cmp.id, "discarded", null);
        return;
      }
      if (primaryState) cmp.primaryStateId = primaryState;
      this.closingComparisons.add(cmp.id);
      this.launch.cancelPending(cmp.id, "session suspended");
      await this.launch.cancelLaunches(cmp.id);
      await this.cancelEvidence(cmp.id);
      await cand.headCommit.catch(() => undefined);
      await this.launch.terminateCandidateProcess(cand.terminalId, cand.pid, cand.lstart);
      cand.pid = null;
      cand.lstart = null;
      await this.updateManifest(cmp, cand);
      this.launch.clearRoutes(cmp.id);
    }));
    // A creator can be between its source validation and comparison
    // materialization. Wait for the root-scoped owner lease to release so
    // shutdown cannot finish while that continuation still owns worldsRoot.
    await this.uncertainAdmissionOwner?.drain();
    await this.promotionAdmissionOwner?.drain();
    this.releaseAdmissionOwnership();
    this.clearRuns();
    await this.drainRetainedSessionDiscards();
  }
}
