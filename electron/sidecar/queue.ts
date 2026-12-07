/**
 * Bounded ordered sidecar event queue.
 *
 * Owns event classification and the SidecarEventQueue delivery pump.
 * Split from electron/sidecar.ts (issue #38).
 */
import type { SidecarEvent } from "./events.js";


/**
 * Sidecar delivery is lossless for boundary events.  The queue is allowed to
 * replace adjacent progress snapshots, but a full queue rejects admission so
 * the tailer can leave the record on disk and retry it later.
 */
const SIDECAR_EVENT_QUEUE_HIGH_WATER_ITEMS = 256;

const SIDECAR_EVENT_QUEUE_HIGH_WATER_BYTES = 32 * 1024 * 1024;

const SIDECAR_EVENT_QUEUE_IN_FLIGHT_HIGH_WATER = 1;


type SidecarEventClass = "boundary" | "replaceable";


const REPLACEABLE_SIDECAR_KINDS = new Set<SidecarEvent["t"]>([
  // These are latest-state snapshots.  Adjacent snapshots can be replaced;
  // boundaries between them remain in the queue and preserve their order.
  "agent_settings",
  "plan",
]);


function sidecarEventClass(event: SidecarEvent): SidecarEventClass {
  return REPLACEABLE_SIDECAR_KINDS.has(event.t) ? "replaceable" : "boundary";
}


interface SidecarEventQueueOptions {
  maxItems?: number;
  maxBytes?: number;
  maxInFlight?: number;
  onError?: (error: Error, event: SidecarEvent) => void;
  /**
   * Handler attempts before a deterministically failing event is dead-lettered
   * (dropped) instead of retried forever. Defaults to 10 (~9 s of backoff).
   * A poison event must never wedge project close or app shutdown, which
   * await drain(); transients shorter than the budget still recover.
   */
  maxHandlerAttempts?: number;
  /**
   * Called once when an event is dead-lettered. Defaults to console.warn.
   * A dead-lettered boundary event is LOST, not replayed: later events in the
   * same run apply to whatever state the failed handler left behind.
   * Non-idempotent boundary handlers (run-state resets) therefore depend on
   * the next run boundary to re-establish state; replaying the poison event
   * is not an option because it would re-poison the queue.
   */
  onDeadLetter?: (event: SidecarEvent, error: Error, attempts: number) => void;
}


interface SidecarEventQueueStats {
  /** All retained items, including the currently running item. */
  items: number;
  /** UTF-8 bytes retained by waiting and running items. */
  bytes: number;
  inFlight: number;
  inFlightBytes: number;
  /** Events dropped by the bounded-attempt dead-letter path. Never replayed. */
  deadLettered: number;
}


export interface SidecarEventDelivery {
  /** False means the caller must leave the durable record at its cursor. */
  accepted: boolean;
  /**
   * Resolves after the handler completes successfully OR the event is
   * dead-lettered (skipped after bounded handler attempts). Either way the
   * caller must advance past the record: a dead-lettered event will never be
   * redelivered, so its state transition is lost. Rejects only on dispose.
   */
  completed?: Promise<void>;
}


interface QueuedSidecarEvent {
  event: SidecarEvent;
  bytes: number;
  class: SidecarEventClass;
  key: SidecarEvent["t"];
  attempts: number;
  resolve: () => void;
  reject: (error: Error) => void;
}


const SIDECAR_HANDLER_RETRY_MS = 50;

/** Handler attempts before a poison event is dead-lettered. See options docs. */
const SIDECAR_HANDLER_MAX_ATTEMPTS = 10;

/** Admission byte sizes, cached per event object. Backpressure retries
 * re-enqueue the same object every pass; events are immutable once parsed,
 * so re-stringifying on every attempt is pure cost. Weakly held: entries
 * die with their events and never leak across terminals. */
const sidecarEventByteCache = new WeakMap<SidecarEvent, number>();


/** Record pre-measured JSONL record byte length so enqueueTracked skips JSON.stringify. */
export function noteSidecarEventBytes(event: SidecarEvent, bytes: number): void {
  if (Number.isSafeInteger(bytes) && bytes > 0) sidecarEventByteCache.set(event, bytes);
}


function sidecarEventBytes(event: SidecarEvent): number {
  // Events are already parsed and bounded by the tail read.  Keep admission
  // accounting byte-accurate for multibyte prompt/model/path values.
  const cached = sidecarEventByteCache.get(event);
  if (cached !== undefined) return cached;
  const bytes = Buffer.byteLength(JSON.stringify(event), "utf8") + 1;
  sidecarEventByteCache.set(event, bytes);
  return bytes;
}


/** One ordered, bounded event queue for one terminal. */
export class SidecarEventQueue {
  private readonly maxItems: number;
  private readonly maxBytes: number;
  private readonly maxInFlight: number;
  private readonly maxHandlerAttempts: number;
  private readonly queue: QueuedSidecarEvent[] = [];
  private queuedBytes = 0;
  private inFlight = 0;
  private inFlightBytes = 0;
  private deadLettered = 0;
  private disposed = false;
  private drainWaiters: Array<() => void> = [];
  private activeItems = new Set<QueuedSidecarEvent>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly handler: (event: SidecarEvent) => void | Promise<void>,
    options: SidecarEventQueueOptions = {},
  ) {
    this.maxItems = options.maxItems ?? SIDECAR_EVENT_QUEUE_HIGH_WATER_ITEMS;
    this.maxBytes = options.maxBytes ?? SIDECAR_EVENT_QUEUE_HIGH_WATER_BYTES;
    this.maxInFlight = options.maxInFlight ?? SIDECAR_EVENT_QUEUE_IN_FLIGHT_HIGH_WATER;
    this.maxHandlerAttempts = options.maxHandlerAttempts ?? SIDECAR_HANDLER_MAX_ATTEMPTS;
    if (!Number.isSafeInteger(this.maxItems) || this.maxItems < 1) throw new Error("invalid sidecar queue item high-water mark");
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1) throw new Error("invalid sidecar queue byte high-water mark");
    if (!Number.isSafeInteger(this.maxInFlight) || this.maxInFlight < 1) throw new Error("invalid sidecar queue in-flight high-water mark");
    if (!Number.isSafeInteger(this.maxHandlerAttempts) || this.maxHandlerAttempts < 1) throw new Error("invalid sidecar queue handler attempt bound");
    this.onError = options.onError ?? (() => {});
    this.onDeadLetter = options.onDeadLetter ?? ((event, error, attempts) => {
      console.warn(`[sidecar] ${event.t} seq ${event.seq} dead-lettered after ${attempts} handler attempts: ${error.message}`);
    });
  }

  private readonly onError: (error: Error, event: SidecarEvent) => void;
  private readonly onDeadLetter: (event: SidecarEvent, error: Error, attempts: number) => void;

  /** Admit one event and expose the handler-completion acknowledgement. */
  enqueueTracked(event: SidecarEvent): SidecarEventDelivery {
    if (this.disposed) return { accepted: false };
    let bytes: number;
    try {
      bytes = sidecarEventBytes(event);
    } catch {
      return { accepted: false };
    }
    if (!Number.isSafeInteger(bytes) || bytes > this.maxBytes) return { accepted: false };

    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const completed = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    // Callers that ignore `completed` still must not raise unhandled
    // rejections when dispose rejects in-flight acknowledgements.
    void completed.catch(() => {});
    const item = (className: SidecarEventClass = sidecarEventClass(event)): QueuedSidecarEvent => ({
      event,
      bytes,
      class: className,
      key: event.t,
      attempts: 0,
      resolve,
      reject,
    });

    const eventClass = sidecarEventClass(event);
    const previous = this.queue.at(-1);
    // Coalesce only adjacent latest-state snapshots.  Crossing a boundary
    // would move a newer state before that boundary and corrupt ordering.
    if (previous && previous.class === "replaceable" && eventClass === "replaceable" && previous.key === event.t) {
      const nextBytes = this.queuedBytes - previous.bytes + bytes;
      if (this.inFlightBytes + nextBytes > this.maxBytes) return { accepted: false };
      // The previous snapshot is intentionally superseded. It is safe to
      // acknowledge that record because it is not a state-mutating boundary.
      previous.resolve();
      this.queuedBytes = nextBytes;
      this.queue[this.queue.length - 1] = item(eventClass);
      this.pump();
      return { accepted: true, completed };
    }
    if (this.queue.length + this.inFlight >= this.maxItems || this.queuedBytes + this.inFlightBytes + bytes > this.maxBytes) return { accepted: false };
    this.queue.push(item(eventClass));
    this.queuedBytes += bytes;
    this.pump();
    return { accepted: true, completed };
  }

  /** Diagnostics seam: drainSidecarQueues and tests read depth. Do not delete. */
  stats(): SidecarEventQueueStats {
    return {
      items: this.queue.length + this.inFlight,
      bytes: this.queuedBytes + this.inFlightBytes,
      inFlight: this.inFlight,
      inFlightBytes: this.inFlightBytes,
      deadLettered: this.deadLettered,
    };
  }

  async drain(): Promise<void> {
    if (this.queue.length === 0 && this.inFlight === 0) return;
    await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
  }

  /** Test seam for standalone queues. Runtime drops the Map entry. */
  dispose(): void {
    this.disposed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const error = new Error("sidecar event queue is disposed");
    for (const item of this.queue) item.reject(error);
    for (const item of this.activeItems) item.reject(error);
    this.queue.length = 0;
    this.queuedBytes = 0;
    // A shutdown cannot await an uncooperative handler. The active callback
    // is not cancelled, but no caller remains blocked on this queue; its
    // completion acknowledgement has already been rejected above.
    const waiters = this.drainWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private pump(): void {
    if (this.retryTimer) return;
    while (!this.disposed && this.inFlight < this.maxInFlight && this.queue.length > 0) {
      const item = this.queue.shift()!;
      this.queuedBytes -= item.bytes;
      this.inFlight++;
      this.inFlightBytes += item.bytes;
      this.activeItems.add(item);
      void Promise.resolve()
        .then(() => this.handler(item.event))
        .then(() => {
          this.activeItems.delete(item);
          this.inFlight--;
          this.inFlightBytes -= item.bytes;
          item.resolve();
          this.resolveDrainWaiters();
          this.pump();
        })
        .catch((error: unknown) => {
          const normalized = error instanceof Error ? error : new Error(String(error));
          try {
            this.onError(normalized, item.event);
          } catch {
            /* Diagnostics must never break queue recovery. */
          }
          this.inFlight--;
          this.inFlightBytes -= item.bytes;
          this.activeItems.delete(item);
          if (this.disposed) {
            item.reject(normalized);
          } else if (item.attempts + 1 >= this.maxHandlerAttempts) {
            // Dead-letter: a deterministically failing handler must not wedge
            // the queue (and the close/shutdown drains awaiting it) forever.
            // The event is SKIPPED, not replayed: resolve its acknowledgement
            // so the tailer advances past the poison record, record the loss,
            // and continue with the next event. See onDeadLetter docs for the
            // non-idempotent boundary semantics this skip implies.
            this.deadLettered++;
            item.resolve();
            try {
              this.onDeadLetter(item.event, normalized, item.attempts + 1);
            } catch {
              /* Diagnostics must never break queue recovery. */
            }
            this.pump();
          } else {
            // Put the exact item back at the head. A later boundary may
            // never pass a failed one, and the tailer's durable cursor stays
            // behind until this acknowledgement succeeds.
            this.queue.unshift(item);
            this.queuedBytes += item.bytes;
            item.attempts++;
            this.scheduleRetry(item.attempts);
          }
          this.resolveDrainWaiters();
        });
    }
  }

  private scheduleRetry(attempts: number): void {
    if (this.retryTimer || this.disposed) return;
    const delay = Math.min(2000, SIDECAR_HANDLER_RETRY_MS * 2 ** Math.min(attempts - 1, 5));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.pump();
    }, delay);
  }

  private resolveDrainWaiters(): void {
    if (this.queue.length !== 0 || this.inFlight !== 0) return;
    const waiters = this.drainWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}
