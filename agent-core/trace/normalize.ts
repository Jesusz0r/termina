/**
 * Trace input normalization into schema shapes.
 *
 * Owns coercion helpers that build immutable schema values from unknown
 * inputs. Split from agent-core/trace.ts (issue #38).
 */
import { isRecord } from "../../shared/guards.ts";
import { MAX_ARRAY_ITEMS, MAX_CACHE_MARKER_POSITIONS, MAX_HOST_CONTEXT_FILES, MAX_ID_CHARS, MAX_RECLAIM_TARGETS, MAX_STRING_CHARS, MAX_TOOL_OUTCOMES, MAX_TRACE_INDEX_ENTRIES, NO_QUIET_WINS_CLASS, TRACE_SCHEMA_VERSION } from "./schema.ts";
import type { ExistingTraceRole, StoredTraceRecord, TraceLinkIndex, TraceManifest, TraceBoundedToolOutput, TraceCache, TraceCacheInput, TraceCacheMissAttribution, TraceCachePolicy, TraceCachePolicyInput, TraceContinuation, TraceCost, TraceCostComponents, TraceCostInput, TraceCostScope, TraceCostUnits, TraceHostContext, TraceHostContextFile, TraceReclaimEvidence, TraceReclaimTarget, TraceRevisions, TraceRevisionsInput, TraceToolOutcome, TraceUsage, TraceUsageInput } from "./schema.ts";


export function freezeDeep<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    if (Array.isArray(value)) {
      for (const item of value) freezeDeep(item);
    } else {
      for (const item of Object.values(value as Record<string, unknown>)) freezeDeep(item);
    }
    Object.freeze(value);
  }
  return value;
}


const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;

function exceedsCodePointLimit(value: string, limit: number): boolean {
  if (value.length <= limit) return false;
  let count = 0;
  for (let i = 0; i < value.length; ) {
    const cp = value.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    if (++count > limit) return true;
  }
  return false;
}

export function text(value: unknown, name: string, required = false): string | null {
  if (value === null || value === undefined) {
    if (required) throw new Error(`${name} is required`);
    return null;
  }
  if (typeof value !== "string") throw new Error(`${name} must be a string or null`);
  if (exceedsCodePointLimit(value, MAX_STRING_CHARS)) throw new Error(`${name} exceeds ${MAX_STRING_CHARS} characters`);
  if (CONTROL_CHAR_RE.test(value)) throw new Error(`${name} contains a control character`);
  const normalized = required ? value.trim() : value;
  if (required && normalized.length === 0) throw new Error(`${name} must not be empty`);
  return normalized || null;
}


export function id(value: unknown, name: string): string {
  const normalized = text(value, name, true)!;
  if (normalized.length > MAX_ID_CHARS) throw new Error(`${name} exceeds ${MAX_ID_CHARS} characters`);
  return normalized;
}


export function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}


export function nullableInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}


function requiredInteger(value: unknown, name: string): number {
  const normalized = nullableInteger(value);
  if (normalized === null) throw new Error(`${name} must be a nonnegative safe integer`);
  return normalized;
}


function nullableBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}


export function optionalText(value: unknown, name: string): string | null {
  if (value === null || value === undefined || typeof value !== "string") return null;
  try {
    return text(value, name);
  } catch {
    return null;
  }
}


export function stringArray(value: unknown, name: string): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  if (value.length > MAX_ARRAY_ITEMS) throw new Error(`${name} exceeds ${MAX_ARRAY_ITEMS} items`);
  return value.map((item, index) => text(item, `${name}[${index}]`, true)!);
}


function numberArray(value: readonly unknown[] | null | undefined, name: string): number[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  if (value.length > MAX_CACHE_MARKER_POSITIONS || value.some((item) => !Number.isSafeInteger(item) || (item as number) < 0)) return null;
  return value.slice() as number[];
}


function emptyCostComponents(): TraceCostComponents {
  return { input: null, cacheRead: null, cacheWrite: null, output: null, reasoning: null, storage: null };
}


function costComponents(value: unknown): TraceCostComponents {
  if (!isRecord(value)) return emptyCostComponents();
  return {
    input: nullableNumber(value.input),
    cacheRead: nullableNumber(value.cacheRead),
    cacheWrite: nullableNumber(value.cacheWrite),
    output: nullableNumber(value.output),
    reasoning: nullableNumber(value.reasoning),
    storage: nullableNumber(value.storage),
  };
}


function costScope(value: unknown): TraceCostScope | null {
  if (!isRecord(value)) return null;
  const provider = optionalText(value.provider, "cost scope provider");
  const protocol = optionalText(value.protocol, "cost scope protocol");
  const model = optionalText(value.model, "cost scope model");
  const route = optionalText(value.route, "cost scope route");
  const role = value.role === "main" || value.role === "summary" ? value.role : null;
  if (provider === null || protocol === null || model === null || route === null || role === null) return null;
  return freezeDeep({ provider, protocol, model, route, role });
}


function costUnits(value: unknown): TraceCostUnits | null {
  if (!isRecord(value)) return null;
  return freezeDeep({
    input: optionalText(value.input, "cost units input"),
    cacheRead: optionalText(value.cacheRead, "cost units cacheRead"),
    cacheWrite: optionalText(value.cacheWrite, "cost units cacheWrite"),
    output: optionalText(value.output, "cost units output"),
    reasoning: optionalText(value.reasoning, "cost units reasoning"),
    storage: optionalText(value.storage, "cost units storage"),
  });
}


function missAttribution(value: TraceCacheInput["missAttribution"] | null | undefined): TraceCacheMissAttribution {
  if (!isRecord(value)) {
    return freezeDeep({
      attributed: null,
      primary: null,
      contributing: [],
      missedTokens: null,
      gapMs: null,
      missingFields: [],
      noiseFloorTokens: null,
    });
  }
  // Parse each list independently: a throwing contributing list must not
  // discard an otherwise valid missingFields list (or vice versa).
  let contributing: string[] = [];
  try {
    contributing = stringArray(value.contributing, "cache miss contributing");
  } catch {
    /* Unknown provider diagnostics remain empty rather than breaking the trace. */
  }
  let missingFields: string[] = [];
  try {
    missingFields = stringArray(value.missingFields, "cache miss missingFields");
  } catch {
    /* Unknown provider diagnostics remain empty rather than breaking the trace. */
  }
  return freezeDeep({
    attributed: nullableBoolean(value.attributed),
    primary: optionalText(value.primary, "cache miss primary"),
    contributing,
    missedTokens: nullableNumber(value.missedTokens),
    gapMs: nullableNumber(value.gapMs),
    missingFields,
    noiseFloorTokens: nullableNumber(value.noiseFloorTokens),
  });
}


function boundedToolOutput(value: unknown): TraceBoundedToolOutput | null {
  return isRecord(value) ? boundedToolOutputFields(value) : null;
}

function boundedToolOutputFields(value: Record<string, unknown>): TraceBoundedToolOutput {
  return freezeDeep({
    state: optionalText(value.state, "tool output state"),
    direction: optionalText(value.direction, "tool output direction"),
    limitBytes: nullableInteger(value.limitBytes),
    inputBytes: nullableInteger(value.inputBytes),
    retainedBytes: nullableInteger(value.retainedBytes),
    omittedBytes: nullableInteger(value.omittedBytes),
    outputBytes: nullableInteger(value.outputBytes ?? value.bytes),
    truncated: nullableBoolean(value.truncated),
  });
}


function hostContextFile(value: unknown): TraceHostContextFile | null {
  if (!isRecord(value)) return null;
  return freezeDeep({
    kind: optionalText(value.kind, "host context file kind"),
    present: nullableBoolean(value.present),
    size: nullableInteger(value.size),
    mtimeMs: nullableNumber(value.mtimeMs),
    consumedBytes: nullableInteger(value.consumedBytes),
    contentHash: optionalText(value.contentHash, "host context file hash"),
  });
}


function hostContext(value: unknown): TraceHostContext | null {
  if (!isRecord(value)) return null;
  const bounded = boundedToolOutputFields(value);
  const files = Array.isArray(value.files)
    ? value.files.slice(0, MAX_HOST_CONTEXT_FILES)
      .map((item) => hostContextFile(item))
      .filter((item): item is TraceHostContextFile => item !== null)
    : [];
  return freezeDeep({ ...bounded, files });
}


function continuation(value: unknown): TraceContinuation | null {
  if (!isRecord(value)) return null;
  return freezeDeep({
    server: optionalText(value.server, "continuation server"),
    tool: optionalText(value.tool, "continuation tool"),
    guidance: optionalText(value.guidance, "continuation guidance"),
  });
}


function toolOutcome(value: unknown): TraceToolOutcome | null {
  if (!isRecord(value)) return null;
  const exitCode = value.exitCode;
  if (exitCode !== undefined && exitCode !== null && (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode))) {
    throw new TypeError("tool outcome exitCode must be an integer, null, or absent");
  }
  return freezeDeep({
    toolName: optionalText(value.toolName, "tool outcome name"),
    toolCallId: optionalText(value.toolCallId, "tool outcome call id"),
    isError: nullableBoolean(value.isError),
    bounded: boundedToolOutput(value.bounded),
    cancellationScope: optionalText(value.cancellationScope, "tool cancellation scope"),
    continuation: continuation(value.continuation),
    repro: optionalText(value.repro, "tool reproduction"),
    stdout: boundedToolOutput(value.stdout),
    stderr: boundedToolOutput(value.stderr),
    exitCode: typeof exitCode === "number" ? exitCode : null,
    signal: optionalText(value.signal, "tool signal"),
  });
}


export function toolOutcomes(value: unknown): TraceToolOutcome[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_TOOL_OUTCOMES)
    .map((item) => toolOutcome(item))
    .filter((item): item is TraceToolOutcome => item !== null);
}


function nestedRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}


function reclaimTarget(value: unknown): TraceReclaimTarget | null {
  if (!isRecord(value)) return null;
  const original = nestedRecord(value.original);
  const fallback = nestedRecord(value.fallback);
  return freezeDeep({
    sseq: nullableInteger(value.sseq),
    sourceSseq: nullableInteger(value.sourceSseq),
    blockIndex: nullableInteger(value.blockIndex),
    action: optionalText(value.action, "reclaim action"),
    originalType: optionalText(value.originalType ?? original?.type, "reclaim original type"),
    originalChars: nullableInteger(value.originalChars ?? original?.chars),
    originalBytes: nullableInteger(value.originalBytes ?? original?.bytes),
    originalSha256: optionalText(value.originalSha256, "reclaim original hash"),
    stubSha256: optionalText(value.stubSha256, "reclaim stub hash"),
    reclaimedTokens: nullableInteger(value.reclaimedTokens),
    tool: optionalText(value.tool ?? fallback?.tool, "reclaim tool"),
    repro: optionalText(value.repro ?? fallback?.repro, "reclaim reproduction"),
    recovery: optionalText(value.recovery ?? fallback?.source, "reclaim recovery"),
    result: optionalText(value.result, "reclaim result"),
  });
}


export function reclaimEvidence(value: unknown): TraceReclaimEvidence | null {
  if (!isRecord(value)) return null;
  const rawTargets = Array.isArray(value.targets) ? value.targets : [];
  const targets = rawTargets.slice(0, MAX_RECLAIM_TARGETS)
    .map((item) => reclaimTarget(item))
    .filter((item): item is TraceReclaimTarget => item !== null);
  return freezeDeep({
    attempted: nullableBoolean(value.attempted),
    planned: nullableBoolean(value.planned),
    applied: nullableBoolean(value.applied),
    recovered: nullableBoolean(value.recovered),
    revisionId: optionalText(value.revisionId, "reclaim revision id"),
    targetCount: nullableInteger(value.targetCount) ?? (rawTargets.length > 0 ? rawTargets.length : null),
    reclaimedBytes: nullableInteger(value.reclaimedBytes),
    reclaimedTokens: nullableInteger(value.reclaimedTokens),
    source: optionalText(value.source, "reclaim source"),
    recovery: optionalText(value.recovery, "reclaim recovery"),
    error: optionalText(value.error, "reclaim error"),
    targets,
  });
}


export function pair(value: unknown, name: string): [number, number] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length !== 2) throw new Error(`${name} must contain two integers`);
  const first = requiredInteger(value[0], `${name}[0]`);
  const second = requiredInteger(value[1], `${name}[1]`);
  if (second < first) throw new Error(`${name} must be ordered`);
  return [first, second];
}


function policy(value: TraceCachePolicyInput | null | undefined): TraceCachePolicy {
  return freezeDeep({
    mode: optionalText(value?.mode, "cache policy mode"),
    ttlMs: nullableNumber(value?.ttlMs),
    namespace: optionalText(value?.namespace, "cache policy namespace"),
    markerCount: nullableInteger(value?.markerCount),
    markerPositions: numberArray(value?.markerPositions, "cache policy markerPositions"),
    rejected: nullableBoolean(value?.rejected),
    fallbackReason: optionalText(value?.fallbackReason, "cache policy fallback reason"),
  });
}


export function usage(value: TraceUsageInput | null | undefined): TraceUsage {
  return freezeDeep({
    input: nullableNumber(value?.input),
    cacheRead: nullableNumber(value?.cacheRead),
    cacheWrite: nullableNumber(value?.cacheWrite),
    output: nullableNumber(value?.output),
    reasoning: nullableNumber(value?.reasoning),
  });
}


export function cost(value: TraceCostInput | null | undefined): TraceCost {
  return freezeDeep({
    usd: nullableNumber(value?.usd),
    source: optionalText(value?.source, "cost source"),
    version: optionalText(value?.version, "cost version"),
    lookedUpAt: optionalText(value?.lookedUpAt, "cost lookup timestamp"),
    knownFields: stringArray(value?.knownFields, "cost knownFields"),
    unknownFields: stringArray(value?.unknownFields, "cost unknownFields"),
    unknownReasons: stringArray(value?.unknownReasons, "cost unknownReasons"),
    scope: costScope(value?.scope),
    units: costUnits(value?.units),
    components: costComponents(value?.components),
    rates: costComponents(value?.rates),
    cacheWriteTtlClass: optionalText(value?.cacheWriteTtlClass, "cost cacheWriteTtlClass"),
    reasoningBilling: optionalText(value?.reasoningBilling, "cost reasoningBilling"),
  });
}


export function cache(value: TraceCacheInput | null | undefined): TraceCache {
  const requested = policy(value?.requested);
  const effective = policy(value?.effective);
  return freezeDeep({
    namespace: optionalText(value?.namespace, "cache namespace"),
    requested,
    effective,
    markerCount: nullableInteger(value?.markerCount),
    markerPositions: numberArray(value?.markerPositions, "cache markerPositions"),
    rejected: nullableBoolean(value?.rejected),
    fallbackReason: optionalText(value?.fallbackReason, "cache fallback reason"),
    cacheKeyHash: optionalText(value?.cacheKeyHash, "cache key hash"),
    modelSettingsHash: optionalText(value?.modelSettingsHash, "model settings hash"),
    toolsHash: optionalText(value?.toolsHash, "tools hash"),
    serializedToolsHash: optionalText(value?.serializedToolsHash, "serialized tools hash"),
    serializedToolsBytes: nullableInteger(value?.serializedToolsBytes),
    stablePrefixHash: optionalText(value?.stablePrefixHash, "stable prefix hash"),
    reusablePrefixHash: optionalText(value?.reusablePrefixHash, "reusable prefix hash"),
    reusablePrefixItems: nullableInteger(value?.reusablePrefixItems),
    comparedPrefixHash: optionalText(value?.comparedPrefixHash, "compared prefix hash"),
    comparedPrefixItems: nullableInteger(value?.comparedPrefixItems),
    messagePrefixHash: optionalText(value?.messagePrefixHash, "message prefix hash"),
    workingSetHash: optionalText(value?.workingSetHash, "working set hash"),
    workingSetChanged: nullableBoolean(value?.workingSetChanged),
    hostContext: hostContext(value?.hostContext),
    retryPromptIdentical: nullableBoolean(value?.retryPromptIdentical),
    codexTurnStateUsed: typeof value?.codexTurnStateUsed === "boolean" ? value.codexTurnStateUsed : null,
    missAttribution: missAttribution(value?.missAttribution),
  });
}


export function revisions(value: TraceRevisionsInput | null | undefined): TraceRevisions {
  return freezeDeep({
    count: nullableInteger(value?.count),
    kinds: stringArray(value?.kinds, "revision kinds"),
  });
}


/** Named critical class (#237); null when the settle is not that class. */
export function criticalClass(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value !== NO_QUIET_WINS_CLASS) throw new Error("criticalClass must be No Quiet Wins or null");
  return NO_QUIET_WINS_CLASS;
}

function isExistingTraceRole(value: unknown): value is ExistingTraceRole {
  return value === "main" || value === "summary" || value === "critic";
}

function existingStringArray(value: unknown): { valid: boolean; values: string[] } {
  if (!Array.isArray(value) || value.length > MAX_ARRAY_ITEMS) return { valid: false, values: [] };
  const values: string[] = [];
  for (const item of value) {
    if (!validExistingId(item)) return { valid: false, values: [] };
    values.push(item);
  }
  return { valid: true, values };
}

function validTraceTurn(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

function validTraceLinkIndex(value: unknown): value is TraceLinkIndex {
  if (!isRecord(value) || value.schemaVersion !== TRACE_SCHEMA_VERSION || value.kind !== "trace-link-index" ||
    typeof value.complete !== "boolean" || !validExistingId(value.updatedAt) ||
    !Array.isArray(value.attempts) || !Array.isArray(value.settlements) ||
    value.attempts.length > MAX_TRACE_INDEX_ENTRIES || value.settlements.length > MAX_TRACE_INDEX_ENTRIES ||
    value.attempts.length + value.settlements.length > MAX_TRACE_INDEX_ENTRIES) return false;
  const attemptKeys = new Set<string>();
  const retainedTurns = new Set<number>();
  for (const item of value.attempts) {
    if (!isRecord(item) || !validExistingId(item.runId) || !validExistingId(item.taskId) || !validExistingId(item.attemptId) ||
      !isExistingTraceRole(item.role) || typeof item.retained !== "boolean" ||
      !validTraceTurn(item.traceTurn) || typeof item.unknown !== "boolean") return false;
    const key = JSON.stringify([item.runId, item.attemptId]);
    if (attemptKeys.has(key)) return false;
    attemptKeys.add(key);
    // One turn file holds one record: duplicate retained turns would collide
    // in recordsByTurn and resurrect ghost retained entries.
    if (item.retained && item.traceTurn !== null) {
      if (retainedTurns.has(item.traceTurn)) return false;
      retainedTurns.add(item.traceTurn);
    }
  }
  const settlementKeys = new Set<string>();
  for (const item of value.settlements) {
    if (!isRecord(item)) return false;
    const attemptIds = existingStringArray(item.attemptIds);
    const summaryAttemptIds = existingStringArray(item.summaryAttemptIds);
    if (!validExistingId(item.runId) || !validExistingId(item.taskId) ||
      !attemptIds.valid || !summaryAttemptIds.valid ||
      (item.finalAttemptId !== null && item.finalAttemptId !== undefined && !validExistingId(item.finalAttemptId)) ||
      typeof item.retained !== "boolean" || !validTraceTurn(item.traceTurn) || typeof item.unknown !== "boolean") return false;
    const attemptIdSet = new Set(attemptIds.values);
    if (attemptIdSet.size !== attemptIds.values.length ||
      new Set(summaryAttemptIds.values).size !== summaryAttemptIds.values.length ||
      summaryAttemptIds.values.some((idValue) => !attemptIdSet.has(idValue)) ||
      (item.finalAttemptId !== null && item.finalAttemptId !== undefined && !attemptIdSet.has(item.finalAttemptId))) return false;
    const key = JSON.stringify([item.runId, item.taskId]);
    if (settlementKeys.has(key)) return false;
    settlementKeys.add(key);
    if (item.retained && item.traceTurn !== null) {
      if (retainedTurns.has(item.traceTurn)) return false;
      retainedTurns.add(item.traceTurn);
    }
  }
  return true;
}

export function validExistingId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_CHARS && !CONTROL_CHAR_RE.test(value);
}

export function nonnegativeCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validPriorManifest(value: unknown): value is TraceManifest {
  if (!isRecord(value) || value.schemaVersion !== TRACE_SCHEMA_VERSION || value.kind !== "trace-manifest") return false;
  for (const field of [
    "retainedRecords",
    "omittedRecords",
    "writeFailures",
    "malformedRecords",
    "partialRecords",
    "scanOmittedRecords",
    "manifestErrors",
    "retentionFailures",
    "manifestWriteFailures",
    "indexWriteFailures",
    "lastTraceTurn",
  ]) {
    if (!nonnegativeCounter(value[field])) return false;
  }
  if (!validExistingId(value.updatedAt)) return false;
  if (!isRecord(value.startup) || !validExistingId(value.startup.namespace) ||
    !validExistingId(value.startup.startedAt) || !isRecord(value.startup.reset) ||
    typeof value.startup.reset.requested !== "boolean" || typeof value.startup.reset.applied !== "boolean" ||
    !nonnegativeCounter(value.startup.reset.omittedRecords) || !nonnegativeCounter(value.startup.reset.failedRecords) ||
    !nonnegativeCounter(value.startup.preexistingRecords) ||
    !nonnegativeCounter(value.startup.preexistingMalformedRecords) ||
    !nonnegativeCounter(value.startup.preexistingPartialRecords) ||
    !nonnegativeCounter(value.startup.preexistingScanOmittedRecords) ||
    (value.startup.error !== null && typeof value.startup.error !== "string")) return false;
  if (!isRecord(value.linkIndex) || typeof value.linkIndex.path !== "string" || value.linkIndex.path.length === 0 ||
    typeof value.linkIndex.complete !== "boolean" || !nonnegativeCounter(value.linkIndex.attempts) ||
    !nonnegativeCounter(value.linkIndex.settlements) || !nonnegativeCounter(value.linkIndex.unknown) ||
    !nonnegativeCounter(value.linkIndex.writeFailures) ||
    (value.linkIndex.error !== null && typeof value.linkIndex.error !== "string")) return false;
  return true;
}

export function parseTraceManifest(value: unknown): TraceManifest | null {
  return validPriorManifest(value) ? freezeDeep(value) : null;
}

export function parseTraceLinkIndex(value: unknown): TraceLinkIndex | null {
  if (!validTraceLinkIndex(value)) return null;
  return freezeDeep({ ...value, settlements: value.settlements.map((entry) => ({ ...entry, finalAttemptId: entry.finalAttemptId ?? null })) });
}

/** Trace lock metadata has its own shape, not an attempt or a settlement. */
export function parseTraceLockOwner(value: unknown): { pid: number | null; token: string | null } | null {
  if (!isRecord(value)) return null;
  const { pid, token } = value;
  return {
    pid: nonnegativeCounter(pid) && pid > 0 ? pid : null,
    token: typeof token === "string" ? token : null,
  };
}

function storedLink(value: unknown): string | null | undefined {
  return value === null || value === undefined ? null : validExistingId(value) ? value : undefined;
}

/** Parse the existing on-disk read shape. Missing metadata remains unknown. */
export function parseTraceRecord(value: unknown): StoredTraceRecord | null {
  if (!isRecord(value) || value.schemaVersion !== TRACE_SCHEMA_VERSION
    || !validExistingId(value.runId) || !validExistingId(value.taskId)) return null;
  const { runId, taskId, recordType } = value;
  try {
    if (recordType === "attempt") {
      if (!validExistingId(value.attemptId)) return null;
      const rawToolOutcomes = value.toolOutcomes;
      // Stored evidence must be complete. The write-side cap cannot truncate it.
      if (Array.isArray(rawToolOutcomes) && rawToolOutcomes.length > MAX_TOOL_OUTCOMES) return null;
      const role = value.role === undefined || value.role === null ? null : isExistingTraceRole(value.role) ? value.role : undefined;
      const parentAttemptId = storedLink(value.parentAttemptId);
      const retryOfAttemptId = storedLink(value.retryOfAttemptId);
      if (role === undefined || parentAttemptId === undefined || retryOfAttemptId === undefined) return null;
      const usageValue = isRecord(value.usage) ? value.usage : {};
      const costValue = isRecord(value.cost) ? value.cost : {};
      // Corrupt counters are not unknown evidence. Do not include them in reports.
      const counters = [usageValue.input, usageValue.cacheRead, usageValue.cacheWrite, usageValue.output, usageValue.reasoning, costValue.usd];
      if (counters.some((counter) => typeof counter === "number" && nullableNumber(counter) === null)) return null;
      const cacheValue = isRecord(value.cache) ? value.cache : {};
      const revisionsValue = isRecord(value.revisions) ? value.revisions : {};
      return freezeDeep({
        schemaVersion: TRACE_SCHEMA_VERSION, recordType, runId, taskId, attemptId: value.attemptId,
        parentAttemptId, retryOfAttemptId, role,
        provider: optionalText(value.provider, "provider"), protocol: optionalText(value.protocol, "protocol"),
        route: optionalText(value.route, "route"), model: optionalText(value.model, "model"),
        taskClass: optionalText(value.taskClass, "taskClass"), requestedEffort: optionalText(value.requestedEffort, "requestedEffort"),
        effectiveEffort: optionalText(value.effectiveEffort, "effectiveEffort"), status: optionalText(value.status, "status"),
        retryCount: nullableInteger(value.retryCount), fallbackReason: optionalText(value.fallbackReason, "fallbackReason"),
        storageSeqRange: pair(value.storageSeqRange, "storageSeqRange"), toolNames: stringArray(value.toolNames, "toolNames"),
        startedAtMs: nullableNumber(value.startedAtMs), endedAtMs: nullableNumber(value.endedAtMs),
        ttftMs: nullableNumber(value.ttftMs), turnMs: nullableNumber(value.turnMs),
        usage: usage(usageValue), cost: cost(costValue), cache: cache(cacheValue),
        toolOutcomes: toolOutcomes(rawToolOutcomes), reclaimEvidence: reclaimEvidence(value.reclaimEvidence),
        revisions: revisions(revisionsValue), wasteTokens: nullableNumber(value.wasteTokens),
        wasteCause: optionalText(value.wasteCause, "wasteCause"), providerError: optionalText(value.providerError, "providerError"),
        sessionLengthBucket: optionalText(value.sessionLengthBucket, "sessionLengthBucket"),
      });
    }
    if (recordType !== "task-settled") return null;
    const finalAttemptId = storedLink(value.finalAttemptId);
    if (finalAttemptId === undefined) return null;
    const attemptIds = value.attemptIds == null ? null : stringArray(value.attemptIds, "attemptIds");
    const summaryAttemptIds = value.summaryAttemptIds == null ? null : stringArray(value.summaryAttemptIds, "summaryAttemptIds");
    const outcome = isRecord(value.outcome) ? value.outcome : {};
    return freezeDeep({
      schemaVersion: TRACE_SCHEMA_VERSION, recordType, runId, taskId,
      taskClass: optionalText(value.taskClass, "taskClass"), attemptCount: nullableInteger(value.attemptCount),
      finalAttemptId, attemptIds, summaryAttemptIds,
      outcome: { status: optionalText(outcome.status, "outcome status"), criteriaHash: optionalText(outcome.criteriaHash, "outcome criteria hash") },
      criticalClass: criticalClass(value.criticalClass),
    });
  } catch {
    return null;
  }
}
