/**
 * Sidecar JSONL record parsing.
 *
 * Owns record parsing and envelope/body decoding into SidecarEvents.
 * Split from electron/sidecar.ts (issue #38).
 */
import type { SidecarEvent, SidecarMeta, ToolEdits } from "./events.js";
import type { AgentInterventionChoice } from "../../shared/types.js";
import { SIDECAR_TOOL_EDIT_ELEMENTS, SIDECAR_TOOL_EDIT_FIELD_BYTES, SIDECAR_TOOL_EDIT_TOTAL_BYTES } from "./events.js";


const SIDECAR_KINDS = new Set<SidecarEvent["t"]>([
  "mutation_request",
  "mutation_finished",
  "preflight_request",
  "preflight_cancel",
  "prompt",
  "steer_input",
  "checkpoint_request",
  "checkpoint_result",
  "session_ready",
  "agent_start",
  "agent_start_rejected",
  "agent_settled",
  "agent_settings",
  "plan",
  "tool",
  "tool_end",
  "intervention_requested",
  "intervention_resolved",
  "subagent_spawn",
  "subagent_cancel",
]);


/** One JSONL object. Arrays, primitives, and malformed JSON are not records. */
export function parseSidecarRecord(line: string): Record<string, unknown> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}


/** bridgeId plus a monotonic seq. Unknown kinds still occupy this slot. */
export function sidecarEnvelope(rec: Record<string, unknown>): SidecarMeta | null {
  const bridgeId = rec.bridgeId;
  const seq = rec.seq;
  const generation = rec.generation;
  if (typeof bridgeId !== "string" || bridgeId.length === 0) return null;
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) return null;
  return {
    bridgeId,
    seq,
    ...(typeof rec.producerPid === "number" && Number.isSafeInteger(rec.producerPid) && rec.producerPid > 0
      ? { producerPid: rec.producerPid } : {}),
    ...(typeof generation === "string" && generation.length > 0 && generation.length <= 256 ? { generation } : {}),
  };
}


export function sidecarEventFromRecord(rec: Record<string, unknown>): SidecarEvent | null {
  const envelope = sidecarEnvelope(rec);
  if (!envelope) return null;
  return sidecarEventBody(envelope, rec);
}


function isSidecarKind(t: string): t is SidecarEvent["t"] {
  return SIDECAR_KINDS.has(t as SidecarEvent["t"]);
}


export function sidecarEventBody(meta: SidecarMeta, rec: Record<string, unknown>): SidecarEvent | null {
  const t = rec.t;
  if (typeof t !== "string" || !isSidecarKind(t)) return null;
  switch (t) {
    case "preflight_request":
      return {
        ...meta,
        t: "preflight_request",
        requestId: optionalString(rec.requestId),
        hasImages: optionalBoolean(rec.hasImages),
        readOnly: optionalBoolean(rec.readOnly),
        deadlineAt: optionalSafeInteger(rec.deadlineAt),
      };
    case "mutation_request":
    case "mutation_finished":
      return { ...meta, t, requestId: optionalString(rec.requestId) };
    case "preflight_cancel":
      return { ...meta, t: "preflight_cancel", requestId: optionalString(rec.requestId) };
    case "prompt":
      return { ...meta, t: "prompt", file: optionalString(rec.file), hasPreflight: optionalBoolean(rec.hasPreflight) };
    case "steer_input":
      return { ...meta, t: "steer_input", behavior: optionalString(rec.behavior) };
    case "checkpoint_request":
      return {
        ...meta,
        t: "checkpoint_request",
        requestId: optionalString(rec.requestId),
        kind: optionalString(rec.kind),
        entryId: optionalStringOrNull(rec.entryId),
      };
    case "checkpoint_result":
      return {
        ...meta,
        t: "checkpoint_result",
        requestId: optionalString(rec.requestId),
        ok: optionalBoolean(rec.ok),
        error: optionalStringOrNull(rec.error),
      };
    case "session_ready":
      return {
        ...meta,
        t: "session_ready",
        opId: optionalString(rec.opId),
        ok: optionalBoolean(rec.ok),
        error: optionalStringOrNull(rec.error),
      };
    case "agent_start":
      return {
        ...meta,
        t: "agent_start",
        preflightRequestId: optionalStringOrNull(rec.preflightRequestId),
        preflightToken: optionalStringOrNull(rec.preflightToken),
        sessionFile: optionalStringOrNull(rec.sessionFile),
        sessionId: optionalStringOrNull(rec.sessionId),
        entryId: optionalStringOrNull(rec.entryId),
        parentEntryId: optionalStringOrNull(rec.parentEntryId),
        model: optionalStringOrNull(rec.model),
        thinkingLevel: optionalStringOrNull(rec.thinkingLevel),
        permissions: optionalPermissionMode(rec.permissions),
      };
    case "agent_start_rejected":
      return { ...meta, t: "agent_start_rejected", error: optionalStringOrNull(rec.error) };
    case "agent_settled":
      return { ...meta, t: "agent_settled", error: optionalStringOrNull(rec.error) };
    case "agent_settings":
      return {
        ...meta,
        t: "agent_settings",
        model: optionalStringOrNull(rec.model),
        thinkingLevel: optionalStringOrNull(rec.thinkingLevel),
        usage: optionalStringOrNull(rec.usage),
        permissions: optionalPermissionMode(rec.permissions),
      };
    case "plan":
      return { ...meta, t: "plan", text: optionalString(rec.text) };
    case "tool": {
      const bounded = boundedEdits(rec.edits);
      return {
        ...meta,
        t: "tool",
        toolName: optionalString(rec.toolName),
        path: optionalString(rec.path),
        edits: bounded.edits,
        editsTruncated: bounded.clipped || optionalBoolean(rec.editsTruncated),
        editsBytes: optionalSafeInteger(rec.editsBytes),
        editsCount: optionalSafeInteger(rec.editsCount),
        editsSha256: optionalString(rec.editsSha256),
        toolCallId: optionalString(rec.toolCallId),
        entryId: optionalStringOrNull(rec.entryId),
      };
    }
    case "tool_end":
      return { ...meta, t: "tool_end", toolCallId: optionalString(rec.toolCallId), isError: optionalBoolean(rec.isError), entryId: optionalStringOrNull(rec.entryId) };
    case "intervention_requested": {
      const requestId = interventionRequestId(rec.requestId);
      const since = optionalSafeInteger(rec.since);
      if (!requestId || rec.kind !== "permission" || since === undefined || since === 0) return null;
      const promptSummary = optionalInterventionSummary(rec.promptSummary);
      const choices = optionalInterventionChoices(rec.choices);
      const resolvableRemotely = optionalBoolean(rec.resolvableRemotely);
      return {
        ...meta,
        t,
        requestId,
        kind: "permission",
        since,
        ...(promptSummary !== undefined ? { promptSummary } : {}),
        ...(choices !== undefined ? { choices } : {}),
        ...(resolvableRemotely !== undefined ? { resolvableRemotely } : {}),
      };
    }
    case "intervention_resolved": {
      const requestId = interventionRequestId(rec.requestId);
      return requestId ? { ...meta, t, requestId } : null;
    }
    case "subagent_spawn":
      return { ...meta, t: "subagent_spawn", runId: optionalString(rec.runId), taskFile: optionalString(rec.taskFile), userRequested: optionalBoolean(rec.userRequested) };
    case "subagent_cancel":
      return { ...meta, t: "subagent_cancel", runId: optionalString(rec.runId) };
  }
}


function interventionRequestId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

function stripControlChars(value: string, maxChars: number): string {
  return value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function optionalInterventionSummary(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = stripControlChars(value, 512);
  return clean || undefined;
}

function optionalInterventionChoices(value: unknown): AgentInterventionChoice[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: AgentInterventionChoice[] = [];
  for (const item of value) {
    if (out.length >= 8) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || typeof rec.label !== "string" || typeof rec.command !== "string") continue;
    const id = stripControlChars(rec.id, 32);
    const label = stripControlChars(rec.label, 80);
    const command = stripControlChars(rec.command, 160);
    if (!id || !label || !command) continue;
    out.push({ id, label, command });
  }
  return out.length > 0 ? out : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalPermissionMode(value: unknown): "always" | "dangerous" | "ask" | undefined {
  return value === "always" || value === "dangerous" || value === "ask" ? value : undefined;
}


function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}


function optionalSafeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}


function optionalStringOrNull(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" ? value : undefined;
}


function utf8BytePrefix(value: string, maxBytes: number): string {
  const source = Buffer.from(value, "utf8");
  if (source.length <= maxBytes) return value;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (source[end]! & 0xc0) === 0x80) end--;
  return source.subarray(0, end).toString("utf8");
}


/** Admit a hostile tool-edit preview within the inbound contract. Elements,
 * fields, and total volume are all capped; anything clipped forces the
 * truncated flag so consumers fall back to file authority. */
function boundedEdits(value: unknown): { edits: ToolEdits | undefined; clipped: boolean } {
  if (!Array.isArray(value)) return { edits: undefined, clipped: false };
  const edits: ToolEdits = [];
  let totalBytes = 2;
  let clipped = false;
  const limit = Math.min(value.length, SIDECAR_TOOL_EDIT_ELEMENTS);
  for (let index = 0; index < limit; index++) {
    const item = value[index];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    let oldText = optionalString(rec.oldText);
    let newText = optionalString(rec.newText);
    if (oldText === undefined && newText === undefined) continue;
    if (oldText !== undefined && Buffer.byteLength(oldText, "utf8") > SIDECAR_TOOL_EDIT_FIELD_BYTES) {
      oldText = utf8BytePrefix(oldText, SIDECAR_TOOL_EDIT_FIELD_BYTES);
      clipped = true;
    }
    if (newText !== undefined && Buffer.byteLength(newText, "utf8") > SIDECAR_TOOL_EDIT_FIELD_BYTES) {
      newText = utf8BytePrefix(newText, SIDECAR_TOOL_EDIT_FIELD_BYTES);
      clipped = true;
    }
    const candidate = { ...(oldText !== undefined ? { oldText } : {}), ...(newText !== undefined ? { newText } : {}) };
    const candidateBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8") + 1;
    if (totalBytes + candidateBytes > SIDECAR_TOOL_EDIT_TOTAL_BYTES) break;
    totalBytes += candidateBytes;
    edits.push(candidate);
  }
  return { edits, clipped: clipped || edits.length < value.length };
}
