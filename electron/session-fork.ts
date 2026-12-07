/**
 * Session-fork client (WORLDLINES §6.7).
 *
 * Request plumbing over the session worker thread. Core session bundle
 * forks stay in session-worker.ts so session parsing, hashing, and durable
 * writes never run on Electron's main thread. Requests are serialized:
 * session files are not concurrent-safe.
 */
import { Worker } from "node:worker_threads";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionRetentionLock } from "../shared/session-retention-lock.js";
import type { SessionHit } from "../shared/types.js";
import type { ExportPatchFile } from "./worldlines/export.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
/** Bound retained operations so a slow worker cannot retain an unbounded chain of closures. */
const SESSION_WORKER_QUEUE_HIGH_WATER = 128;
/** A wedged worker must not hang the export IPC forever. */
const EXPORT_PATCH_TIMEOUT_MS = 60_000;

export interface CoreSessionForkOpts {
  sourceSessionFile: string;
  destinationSessionFile: string;
  throughSeq?: number;
  /** Focused worker test seam; rejected by the session owner outside test mode. */
  testOnlyPostRenameDelayMs?: number;
  /** Lease held by SessionRetentionOwner while the worker materializes the bundle. */
  retentionLease?: SessionRetentionLock;
}

type CoreSessionAdmissionResult = { ok: true } | { ok: false; error: string };

export interface CoreSessionAdmissionRequest {
  op: "admit-core";
  requestId: string;
  sessionFile: string;
}

interface CoreSessionDiscardOpts {
  sessionFile: string;
}

interface SessionSearchOpts {
  query: string;
  /** Project-scoped core session directory; the worker lists it off the main thread. */
  coreDir: string;
  projectCwd: string;
}

type SessionSearchResult =
  | { ok: true; hits: SessionHit[]; error?: string }
  | { ok: false; error: string };

interface ExportPatchOpts {
  files: ExportPatchFile[];
}

type ExportPatchResult =
  | { ok: true; patch: string }
  | { ok: false; error: string };

interface LineDiffOpts {
  before: string;
  after: string;
}

type LineDiffResult =
  | { ok: true; lines: number[] }
  | { ok: false; error: string };

export interface ReadPromptOpts {
  /** Validated absolute prompt payload path (the caller owns the allowlist). */
  path: string;
  maxBytes: number;
  textCap: number;
  contextCap: number;
}

/**
 * Prompt payload read off the main thread. `found: false` is the expected
 * fail-closed (missing/oversize/malformed) — the caller maps it to null/empty
 * without a sync retry. `ok: false` is an unexpected worker rejection and the
 * caller falls back to the identical sync read.
 */
export type ReadPromptResult =
  | { ok: true; found: true; text: string; images: unknown[]; context: string }
  | { ok: true; found: false }
  | { ok: false; error: string };

export type CoreSessionForkResult =
  | { ok: true; sessionFile: string; kept: number }
  | { ok: false; sessionFile: string; commit: "uncertain"; error: string };

type CoreSessionDiscardResult =
  | { ok: true; removed: boolean }
  | { ok: false; error: string };

export interface CoreSessionForkRequest extends CoreSessionForkOpts {
  op: "fork-core";
  requestId: string;
}

export interface CoreSessionDiscardRequest extends CoreSessionDiscardOpts {
  op: "discard-core-empty";
  requestId: string;
}

export interface SessionSearchRequest extends SessionSearchOpts {
  op: "search-sessions";
  requestId: string;
}

export interface ExportPatchRequest extends ExportPatchOpts {
  op: "export-patch";
  requestId: string;
}

export interface LineDiffRequest extends LineDiffOpts {
  op: "line-diff";
  requestId: string;
}

export interface ReadPromptRequest extends ReadPromptOpts {
  op: "read-prompt";
  requestId: string;
}

interface SessionForkCancelRequest {
  op: "cancel";
  requestId: string;
}

interface SessionWorkerShutdownRequest {
  op: "shutdown";
}

export type SessionWorkerRequest = CoreSessionAdmissionRequest | CoreSessionForkRequest | CoreSessionDiscardRequest | SessionSearchRequest | ExportPatchRequest | LineDiffRequest | ReadPromptRequest | SessionForkCancelRequest | SessionWorkerShutdownRequest;

type SessionForkFailure = {
  requestId: string;
  ok: false;
  error: { code: "failed" | "cancelled" | "uncertain"; message: string };
};

export type SessionForkReply =
  | { op: "admit-core-result"; requestId: string; ok: true }
  | (SessionForkFailure & { op: "admit-core-result" })
  | { op: "fork-core-result"; requestId: string; ok: true; sessionFile: string; kept: number }
  | (SessionForkFailure & { op: "fork-core-result" })
  | { op: "discard-core-empty-result"; requestId: string; ok: true; removed: boolean }
  | (SessionForkFailure & { op: "discard-core-empty-result" })
  | { op: "search-sessions-result"; requestId: string; ok: true; hits: SessionHit[]; error?: string }
  | (SessionForkFailure & { op: "search-sessions-result" })
  | { op: "export-patch-result"; requestId: string; ok: true; patch: string }
  | (SessionForkFailure & { op: "export-patch-result" })
  | { op: "line-diff-result"; requestId: string; ok: true; lines: number[] }
  | (SessionForkFailure & { op: "line-diff-result" })
  | { op: "read-prompt-result"; requestId: string; ok: true; found: true; text: string; images: unknown[]; context: string }
  | { op: "read-prompt-result"; requestId: string; ok: true; found: false }
  | (SessionForkFailure & { op: "read-prompt-result" });

export type SessionForkCallOptions = {
  signal?: AbortSignal;
};

type PendingRequest = {
  kind: "admit-core" | "fork-core" | "discard-core-empty" | "search-sessions" | "export-patch" | "line-diff" | "read-prompt";
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  removeAbortListener?: () => void;
  destinationSessionFile?: string;
};

function abortError(message = "session fork cancelled"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export class SessionForkClient {
  private worker: Worker | null = null;
  private pending = new Map<string, PendingRequest>();
  private queue: Promise<void> = Promise.resolve();
  private queuedOperations = 0;
  private seq = 0;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private idleWaiters = new Set<() => void>();

  /** Fork a segmented agent-core bundle entirely inside the session worker. */
  forkCore(opts: CoreSessionForkOpts, callOptions?: SessionForkCallOptions): Promise<CoreSessionForkResult> {
    return this.enqueue(() => {
      if (callOptions?.signal?.aborted) throw abortError();
      return this.dispatch("fork-core", opts, {
        signal: callOptions?.signal,
        destinationSessionFile: opts.destinationSessionFile,
      });
    });
  }

  /** Admission waits outside the fork queue: a queued fork can own its retention lease.
   * The canonical admission lock serializes publication inside the worker. */
  admitCoreSession(sessionFile: string, callOptions?: SessionForkCallOptions): Promise<CoreSessionAdmissionResult> {
    if (this.disposed) return Promise.reject(new Error("session worker disposed"));
    if (callOptions?.signal?.aborted) return Promise.reject(abortError());
    if (this.pending.size >= SESSION_WORKER_QUEUE_HIGH_WATER) {
      return Promise.reject(new Error("session worker queue is at its high-water mark; retry after pending work drains"));
    }
    return this.dispatch("admit-core", { sessionFile }, { signal: callOptions?.signal });
  }

  /** Reclaim an empty core-session bundle through native bound cleanup. */
  discardEmptyCoreSession(sessionFile: string): Promise<CoreSessionDiscardResult> {
    return this.enqueue(() => this.dispatch("discard-core-empty", { sessionFile }));
  }

  /**
   * Search past session files off the main thread. Bypasses the client queue
   * so keystroke searches stay responsive behind long forks; the worker runs
   * searches concurrently (read-only) with its own abort map. Stale results
   * are dropped by the caller's seq fence.
   */
  searchSessions(opts: SessionSearchOpts, callOptions?: SessionForkCallOptions): Promise<SessionSearchResult> {
    if (this.disposed) return Promise.reject(new Error("session worker disposed"));
    if (callOptions?.signal?.aborted) return Promise.reject(abortError());
    return this.dispatch("search-sessions", opts, { signal: callOptions?.signal });
  }

  /**
   * Build an export patch off the main thread. Pure CPU over
   * caller-supplied contents; runs concurrently like search (no shared
   * worker state). Exports are explicit user actions, so no abort lane.
   */
  exportPatch(opts: ExportPatchOpts): Promise<ExportPatchResult> {
    if (this.disposed) return Promise.reject(new Error("session worker disposed"));
    return this.dispatch("export-patch", opts, {
      timeoutMs: EXPORT_PATCH_TIMEOUT_MS,
      timeoutMessage: "export patch timed out",
    });
  }

  /**
   * Line-diff one watcher transition off the main thread (issue #60). Pure CPU
   * over caller-supplied contents; runs concurrently like export-patch. The
   * watcher emit awaits it, so the main loop stays free while PTY/sidecar/IPC
   * interleave. No abort lane: diffs are milliseconds and already bounded by
   * the watcher's in-flight cap.
   */
  lineDiff(opts: LineDiffOpts): Promise<LineDiffResult> {
    if (this.disposed) return Promise.reject(new Error("session worker disposed"));
    return this.dispatch("line-diff", opts);
  }

  /**
   * Read one prompt payload file off the main thread (issue #60). The worker
   * stats, reads, and parses the file; the main thread never holds the 20 MB
   * string. Runs concurrently like export-patch; no abort lane.
   */
  readPrompt(opts: ReadPromptOpts): Promise<ReadPromptResult> {
    if (this.disposed) return Promise.reject(new Error("session worker disposed"));
    return this.dispatch("read-prompt", opts);
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = this.disposeWorker();
    return this.disposePromise;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("session worker disposed"));
    if (this.queuedOperations >= SESSION_WORKER_QUEUE_HIGH_WATER) {
      return Promise.reject(new Error("session worker queue is at its high-water mark; retry after pending work drains"));
    }
    this.queuedOperations += 1;
    const run = this.queue.then(() => {
      if (this.disposed) throw new Error("session worker disposed");
      return operation();
    });
    const settled = run.finally(() => {
      this.queuedOperations -= 1;
    });
    this.queue = settled.then(
      () => undefined,
      () => undefined,
    );
    return settled;
  }

  private dispatch<T>(
    kind: PendingRequest["kind"],
    payload: object,
    opts?: {
      signal?: AbortSignal;
      destinationSessionFile?: string;
      timeoutMs?: number;
      timeoutMessage?: string;
    },
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const requestId = `${kind}-${++this.seq}`;
      const worker = this.ensure();
      const signal = opts?.signal;
      const cancel = (): void => {
        if (!this.pending.has(requestId) || this.worker !== worker) return;
        try {
          worker.postMessage({ op: "cancel", requestId } satisfies SessionForkCancelRequest);
        } catch {
          // A worker failure/exit rejects the same pending request.
        }
      };
      const timer = opts?.timeoutMs !== undefined
        ? setTimeout(() => {
            if (this.takePending(requestId)) reject(new Error(opts.timeoutMessage ?? `${kind} timed out`));
          }, opts.timeoutMs)
        : null;
      this.pending.set(requestId, {
        kind,
        resolve: (value) => {
          if (timer) clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        },
        ...(opts?.destinationSessionFile ? { destinationSessionFile: opts.destinationSessionFile } : {}),
        ...(signal ? { removeAbortListener: () => signal.removeEventListener("abort", cancel) } : {}),
      });
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        worker.postMessage({ ...payload, op: kind, requestId } as SessionWorkerRequest);
        if (signal?.aborted) cancel();
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.takePending(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private ensure(): Worker {
    if (this.disposed) throw new Error("session worker disposed");
    if (this.worker) return this.worker;
    const worker = new Worker(join(__dirname, "session-worker.mjs"));
    this.worker = worker;
    worker.on("message", (msg: SessionForkReply) => {
      if (this.worker !== worker || !msg?.requestId) return;
      const pending = this.pending.get(msg.requestId);
      if (!pending) return;
      const matches =
        (pending.kind === "admit-core" && msg.op === "admit-core-result") ||
        (pending.kind === "fork-core" && msg.op === "fork-core-result") ||
        (pending.kind === "discard-core-empty" && msg.op === "discard-core-empty-result") ||
        (pending.kind === "search-sessions" && msg.op === "search-sessions-result") ||
        (pending.kind === "export-patch" && msg.op === "export-patch-result") ||
        (pending.kind === "line-diff" && msg.op === "line-diff-result") ||
        (pending.kind === "read-prompt" && msg.op === "read-prompt-result");
      if (!matches) return;
      this.takePending(msg.requestId);
      if (msg.ok) pending.resolve(msg);
      else if (msg.error.code === "uncertain" && pending.kind === "fork-core" && pending.destinationSessionFile) {
        pending.resolve({
          ok: false,
          sessionFile: pending.destinationSessionFile,
          commit: "uncertain",
          error: msg.error.message,
        } satisfies CoreSessionForkResult);
      } else if (msg.error.code === "cancelled") pending.reject(abortError(msg.error.message));
      else if (pending.kind === "discard-core-empty" || pending.kind === "admit-core") pending.resolve({ ok: false, error: msg.error.message });
      else pending.reject(new Error(msg.error.message));
    });
    const fail = (error: Error): void => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.reconcilePending(error);
    };
    worker.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
    worker.on("exit", (code) => {
      if (this.worker !== worker) return;
      if (this.pending.size === 0) {
        this.worker = null;
        return;
      }
      fail(new Error(`session worker exited (${code ?? "unknown"})`));
    });
    return worker;
  }

  private takePending(requestId: string): PendingRequest | undefined {
    const pending = this.pending.get(requestId);
    if (!pending) return undefined;
    this.pending.delete(requestId);
    pending.removeAbortListener?.();
    if (this.pending.size === 0) {
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
    }
    return pending;
  }

  private reconcilePending(error: Error): void {
    for (const requestId of [...this.pending.keys()]) {
      const pending = this.takePending(requestId);
      if (!pending) continue;
      if (pending.kind === "fork-core" && pending.destinationSessionFile && existsSync(pending.destinationSessionFile)) {
        pending.resolve({
          ok: false,
          sessionFile: pending.destinationSessionFile,
          commit: "uncertain",
          error: `${error.message}; worker ended after the destination appeared`,
        } satisfies CoreSessionForkResult);
      } else if (pending.kind === "discard-core-empty") {
        pending.resolve({ ok: false, error: `${error.message}; cleanup was not proven and was retained` });
      } else if (pending.kind === "search-sessions") {
        pending.reject(new Error(`${error.message}; session search was not completed`));
      } else if (pending.kind === "export-patch") {
        pending.reject(new Error(`${error.message}; export patch was not completed`));
      } else if (pending.kind === "line-diff") {
        pending.reject(new Error(`${error.message}; line diff was not completed`));
      } else if (pending.kind === "read-prompt") {
        pending.reject(new Error(`${error.message}; prompt read was not completed`));
      } else {
        pending.reject(error);
      }
    }
  }

  private async disposeWorker(): Promise<void> {
    const worker = this.worker;
    if (!worker) return;
    for (const [requestId] of this.pending) {
      try {
        const cancel: SessionForkCancelRequest = { op: "cancel", requestId };
        worker.postMessage(cancel);
      } catch {
        /* worker exit reconciliation below owns the terminal result */
      }
    }
    if (this.pending.size > 0) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.idleWaiters.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, 2_000);
        this.idleWaiters.add(finish);
        if (this.pending.size === 0) finish();
      });
    }
    // Give the worker a chance to dispose the native core client it may have
    // loaded for macOS/Windows bound scratch cleanup. Terminate only if the
    // explicit shutdown cannot complete promptly.
    const exited = new Promise<void>((resolve) => {
      worker.once("exit", () => resolve());
    });
    try {
      worker.postMessage({ op: "shutdown" } satisfies SessionWorkerShutdownRequest);
    } catch {
      /* termination below owns an already-dead worker */
    }
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 250))]);
    if (this.worker === worker) this.worker = null;
    await worker.terminate().catch(() => undefined);
    if (this.pending.size > 0) this.reconcilePending(new Error("session worker disposed before cleanup completed"));
  }
}
