/**
 * Pure reclamation planning and receipt construction.
 *
 * This module never appends, replays, or forks a session. It uses the same
 * JSON/hash primitives as the session owner so recovery metadata describes
 * the exact stored block without creating a second durability path.
 */
import {
  MAX_SESSION_RECORD_BYTES,
  parseSessionBlock,
  parseSessionMessage,
  sessionBlockBytesAndHash,
  sessionBlockChars,
  validateSessionReclaimReceipt,
} from "./session.ts";
import type {
  SessionReclaimOriginal,
  SessionReclaimReceipt,
  SessionReclaimReceiptTarget,
  SessionReclaimRecovery,
  ReplayMessage,
  SessionBlock as Block,
} from "./session.ts";

import { HIGH_WATER, LOW_WATER, PROTECT_TURNS, isUserPrompt } from "./compaction.ts";
import { isRecord } from "../shared/guards.ts";
const PRUNE_MIN_CHARS = 2_048;
export const MANUAL_PRUNE_MIN_CHARS = 1_024;
export const MANUAL_PRUNE_WARM_CACHE_SHARE = 0.5;
export const MANUAL_PRUNE_PRESSURE_FLOOR = 0.5;
export const MANUAL_PRUNE_BREAK_EVEN_RATIO = 0.5;
const MAX_RECEIPT_TARGETS = 256;

type PruneAction = "stub" | "drop";

type ReclaimMessage = {
  role: string;
  content: unknown;
  sseq: number;
  tokens?: number;
};

type ReclaimPlanOptions = {
  systemTokens: number;
  toolSchemaTokens?: number;
  usable: number;
  protectTokens: number;
  fillTokens?: number;
};

/** Planner picks add only measurement/recovery context to the session target. */
export type PrunePick = {
  sseq: number;
  sourceSseq?: number;
  blockIndex: number;
  action: PruneAction;
  original: SessionReclaimOriginal;
  reclaimedTokens: number;
  tool?: string;
  repro?: string;
  fallback: SessionReclaimRecovery;
};

type PruneRevision = SessionReclaimReceipt & {
  type: "revision";
  kind: "prune";
};

type RecoveryPlan = {
  source: "session-record";
  revisionId: string;
  sseq: number;
  blockIndex: number;
  expectedHash: string;
  expectedBytes: number;
  tool: string;
  repro: string | null;
};

type IndexedMessage = ReplayMessage & { inputIndex: number; messageTokens: number };

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function stableJson(value: unknown, cache?: Map<object, string>): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint") return JSON.stringify(String(value));
  if (typeof value === "object") {
    const cached = cache?.get(value);
    if (cached !== undefined) return cached;
    const out = Array.isArray(value)
      ? `[${value.map((item) => stableJson(item, cache)).join(",")}]`
      : isRecord(value)
        ? `{${Object.entries(value)
            .filter(([, item]) => item !== undefined)
            .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
            .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item, cache)}`)
            .join(",")}}`
        : JSON.stringify(String(value));
    cache?.set(value, out);
    return out;
  }
  return JSON.stringify(String(value));
}

function payloadText(block: Block, cache?: Map<object, string>): string | null {
  try {
    if (block.type === "tool_result") {
      if (typeof block.content === "string") return block.content;
      return block.content === undefined ? null : stableJson(block.content, cache);
    }
    if (block.type === "thinking") {
      if (typeof block.thinking === "string") return block.thinking;
      return block.thinking === undefined ? null : stableJson(block.thinking, cache);
    }
    if (block.type === "redacted_thinking") {
      if (typeof block.thinking === "string") return block.thinking;
      if (block.thinking !== undefined) return stableJson(block.thinking, cache);
      if (block.data !== undefined) return stableJson(block.data, cache);
      return stableJson(block, cache);
    }
  } catch {
    return null;
  }
  return null;
}

function visualTokens(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum, part) => sum + visualTokens(part), 0);
  const block = parseSessionBlock(value);
  if (!block) return 0;
  if (block.type === "image") return 2_000;
  return block.type === "tool_result" ? visualTokens(block.content) : 0;
}

function estimateReclaimTokensWithCache(value: unknown, cache?: Map<object, string>): number {
  try {
    const text = typeof value === "string" ? value : stableJson(value, cache);
    return (text ? Math.ceil(Buffer.byteLength(text, "utf8") / 4) : 0) + visualTokens(value);
  } catch {
    return 0;
  }
}

/** Conservative local estimate; provider usage remains authoritative.
 * Visual cost is never used for durable receipt chars, bytes, or hashes. */
export function estimateReclaimTokens(value: unknown): number {
  return estimateReclaimTokensWithCache(value);
}

function isThinkingBlock(block: Block): boolean {
  return block.type === "thinking" || block.type === "redacted_thinking";
}

function normalizeMessages(messages: unknown, cache: Map<object, string>): IndexedMessage[] | null {
  if (!Array.isArray(messages)) return null;
  const seen = new Set<number>();
  const normalized: IndexedMessage[] = [];
  for (let inputIndex = 0; inputIndex < messages.length; inputIndex++) {
    const parsed = parseSessionMessage(messages[inputIndex]);
    if (!parsed.ok) return null;
    const message = parsed.message;
    if (seen.has(message.sseq)) return null;
    seen.add(message.sseq);
    const messageTokens = message.tokens === undefined
      ? estimateReclaimTokensWithCache(message.content, cache)
      : Math.ceil(message.tokens);
    normalized.push({
      role: message.role,
      content: message.content,
      sseq: message.sseq,
      ...(message.tokens === undefined ? {} : { tokens: message.tokens }),
      inputIndex,
      messageTokens,
    });
  }
  normalized.sort((left, right) => left.sseq - right.sseq || left.inputIndex - right.inputIndex);
  return normalized;
}

function validPlanOptions(opts: unknown): opts is ReclaimPlanOptions {
  if (!isRecord(opts)) return false;
  return isFiniteNonNegative(opts.systemTokens) &&
    isFiniteNonNegative(opts.toolSchemaTokens ?? 0) &&
    isFiniteNonNegative(opts.protectTokens) &&
    isFiniteNonNegative(opts.usable) && opts.usable > 0 &&
    (opts.fillTokens === undefined || isFiniteNonNegative(opts.fillTokens));
}

function pickPruneTargets(
  normalized: IndexedMessage[],
  protectedIndexes: ReadonlySet<number>,
  opts: { quota: number; minChars: number; maxTargets: number; jsonCache: Map<object, string> },
): PrunePick[] {
  const picks: PrunePick[] = [];
  // session.ts applies targets in ascending block-index order.  Dropping a
  // block shifts later indexes, so emit at most one drop per message and do
  // not target blocks after that drop in the same revision.
  const dropSelectedByMessage = new Set<number>();
  let reclaimed = 0;
  for (let messageIndex = 0; messageIndex < normalized.length && reclaimed < opts.quota; messageIndex++) {
    if (protectedIndexes.has(messageIndex)) continue;
    const message = normalized[messageIndex]!;
    if (typeof message.content === "string") continue;
    const blocks = message.content;
    for (let blockIndex = 0; blockIndex < blocks.length && reclaimed < opts.quota; blockIndex++) {
      if (dropSelectedByMessage.has(message.sseq)) break;
      const block = blocks[blockIndex]!;
      const type = block.type;
      if (type !== "tool_result" && !isThinkingBlock(block)) continue;
      if (type === "tool_result" && block.stubbed) continue;
      if (isThinkingBlock(block) && !blocks.some((candidate) => !isThinkingBlock(candidate))) continue;
      const chars = sessionBlockChars(block);
      const visual = visualTokens(block);
      if (chars < opts.minChars && visual === 0) continue;
      const payload = payloadText(block, opts.jsonCache);
      if (payload === null) continue;
      const metrics = sessionBlockBytesAndHash(block);
      if (!metrics || metrics.bytes < 1 || metrics.bytes > MAX_SESSION_RECORD_BYTES) continue;
      const original: SessionReclaimOriginal = {
        type: type as string,
        chars,
        bytes: metrics.bytes,
        sha256: metrics.sha256,
      };
      if (original.bytes < original.chars) continue;
      const tool = typeof block.tool === "string" ? block.tool : undefined;
      const repro = typeof block.repro === "string" ? block.repro : undefined;
      const action: PruneAction = isThinkingBlock(block) ? "drop" : "stub";
      const reclaimedTokens = estimateReclaimTokensWithCache(payload, opts.jsonCache) + visual;
      if (reclaimedTokens <= 0) continue;
      const fallback: SessionReclaimRecovery = {
        source: "session-record",
        tool: tool ?? original.type,
        repro: repro ?? null,
      };
      const candidate: SessionReclaimReceiptTarget = {
        sseq: message.sseq,
        blockIndex,
        action,
        original,
        reclaimedTokens,
        ...(tool === undefined ? {} : { tool }),
        ...(repro === undefined ? {} : { repro }),
        fallback: "full-read",
        revisionId: "planner",
        recovery: fallback,
      };
      // Reuse the durable owner's receipt validator for metadata and address
      // bounds; the planner must never emit a pick that construction rejects.
      if (!validateSessionReclaimReceipt({ revisionId: "planner", targets: [candidate] }).ok) continue;
      picks.push({
        sseq: message.sseq,
        blockIndex,
        action,
        original,
        reclaimedTokens,
        ...(tool ? { tool } : {}),
        ...(repro !== undefined ? { repro } : {}),
        fallback,
      });
      reclaimed += reclaimedTokens;
      if (action === "drop") dropSelectedByMessage.add(message.sseq);
      if (picks.length >= opts.maxTargets) return picks;
    }
  }
  return picks;
}

/**
 * Pick oldest eligible blocks until the low-water mark is projected. Source
 * sequence numbers, not mutable array positions, are the durable addresses.
 */
export function planPruneStubs(messages: ReclaimMessage[], opts: ReclaimPlanOptions | null | undefined): PrunePick[] {
  if (!validPlanOptions(opts)) return [];
  const jsonCache = new Map<object, string>();
  const normalized = normalizeMessages(messages, jsonCache);
  if (!normalized) return [];

  const historyTotal = opts.systemTokens + (opts.toolSchemaTokens ?? 0) +
    normalized.reduce((sum, message) => sum + message.messageTokens, 0);
  // Billed truth wins when the local byte heuristic undercounts the provider
  // tokenizer (e.g. Gemini reports 507k while bytes/4 estimates far less).
  // Gate on the larger so a stale/small fill cannot skip reclaim; quota stays
  // on historyTotal so a high billed total alone cannot prune a small history.
  const fill = Math.max(historyTotal, opts.fillTokens ?? historyTotal);
  if (fill < opts.usable * HIGH_WATER) return [];
  const quota = historyTotal - opts.usable * LOW_WATER;
  if (quota <= 0) return [];

  const protectedIndexes = new Set<number>();
  let userTurns = 0;
  let guarded = 0;
  for (let index = normalized.length - 1; index >= 0; index--) {
    const message = normalized[index]!;
    protectedIndexes.add(index);
    guarded += message.messageTokens;
    if (isUserPrompt(message)) {
      userTurns++;
      if (userTurns >= PROTECT_TURNS) break;
    }
  }
  for (let index = normalized.length - 1; index >= 0 && guarded < opts.protectTokens; index--) {
    if (protectedIndexes.has(index)) continue;
    protectedIndexes.add(index);
    guarded += normalized[index]!.messageTokens;
  }

  return pickPruneTargets(normalized, protectedIndexes, {
    quota,
    minChars: PRUNE_MIN_CHARS,
    maxTargets: MAX_RECEIPT_TARGETS,
    jsonCache,
  });
}

/**
 * Plan a model-initiated working-memory prune without waiting for HIGH_WATER.
 * Keeps at least the most recent user/assistant messages intact.
 */
export function planManualPruneStubs(
  messages: ReclaimMessage[],
  opts?: { protectRecentMessages?: number; minChars?: number; maxTargets?: number },
): PrunePick[] {
  const jsonCache = new Map<object, string>();
  const normalized = normalizeMessages(messages, jsonCache);
  if (!normalized || normalized.length === 0) return [];
  const keepRecent = Math.min(
    normalized.length,
    Math.max(1, isFiniteNonNegative(opts?.protectRecentMessages) ? opts!.protectRecentMessages : 2),
  );
  const minChars = isFiniteNonNegative(opts?.minChars) ? opts!.minChars : MANUAL_PRUNE_MIN_CHARS;
  const maxTargets = isFiniteNonNegative(opts?.maxTargets) && opts!.maxTargets > 0
    ? Math.min(MAX_RECEIPT_TARGETS, opts!.maxTargets)
    : MAX_RECEIPT_TARGETS;
  const protectedIndexes = new Set<number>();
  for (let index = normalized.length - keepRecent; index < normalized.length; index++) {
    protectedIndexes.add(index);
  }
  return pickPruneTargets(normalized, protectedIndexes, {
    quota: Number.POSITIVE_INFINITY,
    minChars,
    maxTargets,
    jsonCache,
  });
}

/**
 * Guard model-initiated working-memory pruning against breaking a warm prompt
 * cache when context pressure is low and the projected savings are small
 * compared to the cached prefix that would be rewritten.
 */
export function manualPruneCacheGuard(input: {
  reclaimedTokens: number;
  contextTokens: number;
  usableTokens: number;
  cacheReadTokens: number | null;
  cacheReadShare: number | null;
  noiseFloorTokens: number;
}): { allow: true } | { allow: false; reason: string } {
  const {
    reclaimedTokens,
    contextTokens,
    usableTokens,
    cacheReadTokens,
    cacheReadShare,
    noiseFloorTokens,
  } = input;
  if (
    cacheReadTokens === null ||
    !Number.isFinite(cacheReadTokens) ||
    cacheReadTokens < noiseFloorTokens ||
    cacheReadShare === null ||
    !Number.isFinite(cacheReadShare) ||
    cacheReadShare < MANUAL_PRUNE_WARM_CACHE_SHARE
  ) {
    return { allow: true };
  }
  if (usableTokens > 0 && contextTokens >= usableTokens * MANUAL_PRUNE_PRESSURE_FLOOR) {
    return { allow: true };
  }
  if (reclaimedTokens >= cacheReadTokens * MANUAL_PRUNE_BREAK_EVEN_RATIO) {
    return { allow: true };
  }
  const hitPct = Math.round(cacheReadShare * 100);
  const fillPct = usableTokens > 0 ? Math.round((contextTokens / usableTokens) * 100) : 0;
  return {
    allow: false,
    reason: `warm cache ${hitPct}% (${cacheReadTokens} tok) at ${fillPct}% context exceeds ~${reclaimedTokens} tok reclaimed`,
  };
}

/** Baseline for growth-based prune pacing, owned by the caller. */
export type PruneCooldown = {
  /** Local-estimate total right after the prune applied. */
  baseTotal: number;
  /** Local-estimate tokens that prune reclaimed. */
  reclaimedTokens: number;
};

/**
 * Hold the next automatic prune until genuinely new pressure arrives: the
 * local-estimate growth since the last prune must exceed what that prune
 * reclaimed plus a margin. Turn counts cannot pace this because one model
 * turn can add a full window while ten turns add nothing. Fail-open: invalid
 * input or a shrunken history (summarize/truncate/clear) releases.
 */
export function pruneCooldownHolds(
  cooldown: PruneCooldown | null | undefined,
  currentTotal: number,
  margin: number,
): boolean {
  if (!cooldown) return false;
  if (!Number.isSafeInteger(cooldown.baseTotal) || !Number.isSafeInteger(cooldown.reclaimedTokens)) return false;
  if (!Number.isSafeInteger(currentTotal) || !Number.isSafeInteger(margin)) return false;
  if (cooldown.reclaimedTokens < 0 || margin < 0) return false;
  const growth = currentTotal - cooldown.baseTotal;
  if (growth < 0) return false;
  return growth <= cooldown.reclaimedTokens + margin;
}

/** Build one bounded durable-owner input; callers must split larger plans. */
export function makePruneRevision(revisionId: string, picks: PrunePick[]): PruneRevision {
  if (!Array.isArray(picks) || picks.length === 0) throw new TypeError("prune revision requires targets");
  if (picks.length > MAX_RECEIPT_TARGETS) throw new RangeError("prune revision exceeds 256 targets; split the plan");
  const targets: SessionReclaimReceiptTarget[] = [];
  for (const pick of picks) {
    if (!isRecord(pick)) throw new TypeError("invalid prune pick");
    const target: SessionReclaimReceiptTarget = {
      sseq: pick.sseq,
      ...(pick.sourceSseq === undefined ? {} : { sourceSseq: pick.sourceSseq }),
      blockIndex: pick.blockIndex,
      action: pick.action,
      original: { ...pick.original },
      reclaimedTokens: pick.reclaimedTokens,
      ...(pick.tool === undefined ? {} : { tool: pick.tool }),
      ...(pick.repro === undefined ? {} : { repro: pick.repro }),
      fallback: "full-read",
      revisionId,
      recovery: {
        source: "session-record",
        tool: pick.fallback?.tool ?? pick.tool ?? pick.original?.type,
        repro: pick.fallback?.repro ?? pick.repro ?? null,
      },
    };
    targets.push(target);
  }
  targets.sort((left, right) => left.sseq - right.sseq || left.blockIndex - right.blockIndex || left.original.sha256.localeCompare(right.original.sha256));
  const revision: PruneRevision = { type: "revision", kind: "prune", revisionId, targets };
  const valid = validateSessionReclaimReceipt(revision);
  if (!valid.ok) throw new TypeError(valid.error);
  return revision;
}

/**
 * Translate a validated target into a source-record recovery request. This is
 * only a pure mapping; session.ts performs the actual read and hash check.
 */
export function recoveryPlan(value: unknown): RecoveryPlan | null {
  if (!isRecord(value)) return null;
  const checked = validateSessionReclaimReceipt({ revisionId: value.revisionId, targets: [value] });
  if (!checked.ok) return null;
  const target = checked.receipt.targets[0];
  if (!target) return null;
  return {
    source: "session-record",
    revisionId: target.revisionId,
    sseq: target.sourceSseq ?? target.sseq,
    blockIndex: target.blockIndex,
    expectedHash: target.original.sha256,
    expectedBytes: target.original.bytes,
    tool: target.recovery.tool,
    repro: target.recovery.repro,
  };
}
