/**
 * Per-hunk review patches. Pure line math shared by the renderer (Monaco line
 * changes) and the main process (baseline/current file contents), so it must
 * stay free of Node-only imports.
 *
 * Line numbers follow Monaco's `ITextModel` convention: 1-based, and a pure
 * insertion or deletion is expressed with an end line of `0`.
 */

import { isRecord } from "./guards.ts";

export interface ReviewHunkSpec {
  originalStartLineNumber: number;
  originalEndLineNumber: number;
  modifiedStartLineNumber: number;
  modifiedEndLineNumber: number;
  hash: string;
}

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const SECOND_LANE_SEED = 0x9e3779b9;

function isLineNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function isReviewHunkSpec(value: unknown): value is ReviewHunkSpec {
  if (!isRecord(value)) return false;
  return (
    isLineNumber(value.originalStartLineNumber) &&
    isLineNumber(value.originalEndLineNumber) &&
    isLineNumber(value.modifiedStartLineNumber) &&
    isLineNumber(value.modifiedEndLineNumber) &&
    typeof value.hash === "string"
  );
}

type Eol = "\r\n" | "\n";

/** Dominant line ending, or null when the text has no line break. */
function detectEol(text: string): Eol | null {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "\n") continue;
    if (i > 0 && text[i - 1] === "\r") crlf++;
    else lf++;
  }
  if (crlf === 0 && lf === 0) return null;
  return crlf >= lf ? "\r\n" : "\n";
}

/**
 * Split exactly like a Monaco model: `""` is one empty line, and a trailing
 * newline leaves a final empty element, so joining with the same EOL restores
 * the original trailing-newline state.
 */
function splitLines(text: string): string[] {
  return text.split(/\r\n|\n/);
}

/**
 * Lines covered by `(start, end)`. `end === 0` is a pure insertion point:
 * the slice is empty and `start` is the 0-based index to insert at.
 */
function sliceLines(lines: readonly string[], start: number, end: number, side: string): string[] {
  if (!isLineNumber(start) || !isLineNumber(end)) {
    throw new Error(`Invalid ${side} hunk bounds: ${start}..${end}`);
  }
  if (end === 0) {
    if (start > lines.length) {
      throw new Error(`Invalid ${side} insertion point ${start} for ${lines.length} lines`);
    }
    return [];
  }
  if (start < 1 || start > end || end > lines.length) {
    throw new Error(`Invalid ${side} hunk bounds: ${start}..${end} for ${lines.length} lines`);
  }
  return lines.slice(start - 1, end);
}

function fnvByte(hash: number, byte: number): number {
  return Math.imul(hash ^ byte, FNV_PRIME) >>> 0;
}

function feedUint32(hash: number, value: number): number {
  let next = hash;
  next = fnvByte(next, value & 0xff);
  next = fnvByte(next, (value >>> 8) & 0xff);
  next = fnvByte(next, (value >>> 16) & 0xff);
  next = fnvByte(next, (value >>> 24) & 0xff);
  return next;
}

/** FNV-1a over a line array, framed by the line count and each line length. */
function feedLines(hash: number, lines: readonly string[]): number {
  let next = feedUint32(hash, lines.length);
  for (const line of lines) {
    next = feedUint32(next, line.length);
    for (let i = 0; i < line.length; i++) {
      const code = line.charCodeAt(i);
      next = fnvByte(next, code & 0xff);
      next = fnvByte(next, code >>> 8);
    }
  }
  return next;
}

function hex32(value: number): string {
  return (value >>> 0).toString(16).padStart(8, "0");
}

/**
 * Deterministic dual-lane FNV-1a (32 bits per lane) over both slices. Each lane
 * visits the slices in opposite order, and the length framing keeps
 * `["ab"]` distinct from `["a", "b"]`.
 */
export function computeHunkHash(originalLines: readonly string[], modifiedLines: readonly string[]): string {
  const forward = feedLines(feedLines(FNV_OFFSET_BASIS, originalLines), modifiedLines);
  const backward = feedLines(
    feedLines((FNV_OFFSET_BASIS ^ SECOND_LANE_SEED) >>> 0, modifiedLines),
    originalLines,
  );
  return `${hex32(forward)}${hex32(backward)}`;
}

export function buildHunkSpec(
  baseline: string,
  current: string,
  change: Omit<ReviewHunkSpec, "hash">,
): ReviewHunkSpec {
  const originalLines = sliceLines(
    splitLines(baseline),
    change.originalStartLineNumber,
    change.originalEndLineNumber,
    "original",
  );
  const modifiedLines = sliceLines(
    splitLines(current),
    change.modifiedStartLineNumber,
    change.modifiedEndLineNumber,
    "modified",
  );
  return { ...change, hash: computeHunkHash(originalLines, modifiedLines) };
}

function replaceRange(
  lines: readonly string[],
  start: number,
  end: number,
  replacement: readonly string[],
): string[] {
  const next = lines.slice();
  const index = end === 0 ? start : start - 1;
  const deleteCount = end === 0 ? 0 : end - start + 1;
  next.splice(index, deleteCount, ...replacement);
  return next;
}

/**
 * Replay one hunk in either direction: `revert` restores the baseline slice in
 * `current`, `accept` folds the current slice into `baseline`. The hunk hash is
 * recomputed first, so a stale hunk fails closed instead of patching the wrong
 * lines. The rewritten text keeps its own EOL when it has one.
 */
export function applyHunkReplacement(
  baseline: string,
  current: string,
  hunk: ReviewHunkSpec,
  direction: "revert" | "accept",
): string {
  const baselineLines = splitLines(baseline);
  const currentLines = splitLines(current);
  const originalSlice = sliceLines(
    baselineLines,
    hunk.originalStartLineNumber,
    hunk.originalEndLineNumber,
    "original",
  );
  const modifiedSlice = sliceLines(
    currentLines,
    hunk.modifiedStartLineNumber,
    hunk.modifiedEndLineNumber,
    "modified",
  );
  if (computeHunkHash(originalSlice, modifiedSlice) !== hunk.hash) {
    throw new Error("Review hunk no longer matches the baseline/current content");
  }

  const reverting = direction === "revert";
  const targetText = reverting ? current : baseline;
  const sourceText = reverting ? baseline : current;
  const nextLines = reverting
    ? replaceRange(currentLines, hunk.modifiedStartLineNumber, hunk.modifiedEndLineNumber, originalSlice)
    : replaceRange(baselineLines, hunk.originalStartLineNumber, hunk.originalEndLineNumber, modifiedSlice);
  const eol = detectEol(targetText) ?? detectEol(sourceText) ?? "\n";
  return nextLines.join(eol);
}
