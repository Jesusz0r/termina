/**
 * Shared, provider-independent bounds for tool output.
 *
 * The accumulator counts source bytes as they arrive, keeps only complete
 * UTF-8 code points, and never lets the retained stream grow with the input.
 * A completion state describes the operation that produced the bytes; byte
 * omission is reported separately so a complete operation can still have a
 * deliberately clipped display.
 */

import { Buffer } from "node:buffer";
import { isRecord } from "../shared/guards.ts";
import { isAllowedMediaType, mediaTypeOfName, STORED_IMAGE_NAME, type ImageRef } from "./host/image-types.ts";
import type { McpContinuation } from "./mcp.ts";

/** Default bound for one tool text result (grep pages, generic output). */
export const GREP_BYTE_CAP = 64 * 1024;

export const COMPLETION_STATES = Object.freeze([
  "complete",
  "visit-cap",
  "timeout",
  "interrupted",
  "unreadable",
  "failed",
] as const);

export type CompletionState = (typeof COMPLETION_STATES)[number];

/**
 * A budget or page cap that already returned hits is a partial success.
 * Interrupted, failed, and unreadable searches stay errors even with hits.
 * A cap that returned nothing stays an error so it is not read as "no matches".
 */
export function cappedSearchIsError(state: CompletionState, hitCount: number): boolean {
  if (hitCount > 0 && (state === "complete" || state === "timeout" || state === "visit-cap")) return false;
  return state !== "complete";
}
type BoundedTextDirection = "head" | "tail";

export type BoundedTextMarkerDetails = {
  state: CompletionState;
  inputBytes: number;
  retainedBytes: number;
  omittedBytes: number;
  limitBytes: number;
  direction: BoundedTextDirection;
};

type BoundedTextMarker = string | ((details: BoundedTextMarkerDetails) => string);

type BoundedTextAccumulatorOptions = {
  maxBytes: number;
  direction?: BoundedTextDirection;
  marker?: BoundedTextMarker;
};

type BoundedTextOptions = BoundedTextAccumulatorOptions & {
  state?: CompletionState;
};

export type BoundedText = Readonly<{
  text: string;
  state: CompletionState;
  direction: BoundedTextDirection;
  limitBytes: number;
  inputBytes: number;
  retainedBytes: number;
  omittedBytes: number;
  outputBytes: number;
  truncated: boolean;
}>;

export type BoundedToolResult = BoundedText & Readonly<{
  content: string;
  isError: boolean;
}>;

function isCompletionState(value: string): value is CompletionState {
  return (COMPLETION_STATES as readonly string[]).includes(value);
}

function assertCompletionState(value: string): asserts value is CompletionState {
  if (!isCompletionState(value)) throw new Error(`invalid completion state: ${value}`);
}

function assertLimit(value: number): void {
  if (!Number.isInteger(value) || value < 0) throw new Error("maxBytes must be a non-negative integer");
}

function expectedUtf8Length(first: number): number {
  if (first <= 0x7f) return 1;
  if (first >= 0xc2 && first <= 0xdf) return 2;
  if (first >= 0xe0 && first <= 0xef) return 3;
  if (first >= 0xf0 && first <= 0xf4) return 4;
  return 0;
}

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function isValidUtf8Sequence(sequence: readonly number[]): boolean {
  const first = sequence[0];
  const second = sequence[1];
  if (first === undefined || second === undefined) return sequence.length === 1 && first <= 0x7f;
  if (!isContinuation(second)) return false;
  if (first === 0xe0 && second < 0xa0) return false;
  if (first === 0xed && second >= 0xa0) return false;
  if (first === 0xf0 && second < 0x90) return false;
  if (first === 0xf4 && second >= 0x90) return false;
  return sequence.slice(2).every(isContinuation);
}

/** Return the longest valid UTF-8 prefix that fits in maxBytes. */
export function utf8BytePrefix(value: Uint8Array, maxBytes: number): Buffer {
  if (maxBytes <= 0 || value.byteLength === 0) return Buffer.alloc(0);
  const end = Math.min(value.byteLength, maxBytes);
  let cursor = 0;
  let safeEnd = 0;
  while (cursor < end) {
    const length = expectedUtf8Length(value[cursor]!);
    if (length === 0 || cursor + length > end) break;
    const sequence = Array.from(value.subarray(cursor, cursor + length));
    if (!isValidUtf8Sequence(sequence)) break;
    cursor += length;
    safeEnd = cursor;
  }
  return Buffer.from(value.subarray(0, safeEnd));
}

/** Cut a string at a UTF-8 boundary so byte caps never split a character. */
export function utf8TextPrefix(value: string, maxBytes: number): string {
  const source = Buffer.from(value, "utf8");
  if (source.length <= maxBytes) return value;
  return utf8BytePrefix(source, maxBytes).toString("utf8");
}

/** Keep the trailing complete UTF-8 characters that fit in maxBytes. */
export function utf8TextSuffix(value: string, maxBytes: number): string {
  const source = Buffer.from(value, "utf8");
  if (source.length <= maxBytes) return value;
  const slice = source.subarray(Math.max(0, source.length - maxBytes));
  let start = 0;
  while (start < slice.length && (slice[start]! & 0xc0) === 0x80) start += 1;
  return utf8BytePrefix(slice.subarray(start), slice.length - start).toString("utf8");
}

type FittedText = {
  body: Buffer;
  bodyBytes: number;
  markerBytes: Uint8Array;
};

function defaultMarker(state: CompletionState): string {
  return state === "complete" ? "[output truncated]" : `[output incomplete: ${state}]`;
}

function trimValidUtf8Buffer(
  source: Buffer,
  direction: BoundedTextDirection,
  maxBytes: number,
): Buffer {
  if (maxBytes <= 0 || source.byteLength === 0) return Buffer.alloc(0);
  if (source.byteLength <= maxBytes) return source;
  if (direction === "head") {
    let cut = maxBytes;
    while (cut > 0 && isContinuation(source[cut]!)) cut -= 1;
    return source.subarray(0, cut);
  }
  let start = source.byteLength - maxBytes;
  while (start < source.byteLength && isContinuation(source[start]!)) start += 1;
  return source.subarray(start);
}

/** Fit a complete-code-point body and marker into the final byte budget. */
function fitText(
  source: Buffer,
  direction: BoundedTextDirection,
  maxBytes: number,
  marker: string,
): FittedText {
  let markerBytes: Uint8Array = Buffer.from(marker, "utf8");
  if (markerBytes.byteLength > maxBytes) markerBytes = utf8BytePrefix(markerBytes, maxBytes);
  const separatorBytes = source.byteLength > 0 && markerBytes.byteLength > 0 ? 1 : 0;
  const bodyLimit = Math.max(0, maxBytes - markerBytes.byteLength - separatorBytes);
  const body = trimValidUtf8Buffer(source, direction, bodyLimit);
  return { body, bodyBytes: body.byteLength, markerBytes };
}

function isValidUtf8Slice(bytes: Uint8Array, start: number, length: number): boolean {
  const first = bytes[start];
  if (first === undefined) return false;
  if (length === 1) return first <= 0x7f;
  const second = bytes[start + 1];
  if (second === undefined || !isContinuation(second)) return false;
  if (first === 0xe0 && second < 0xa0) return false;
  if (first === 0xed && second >= 0xa0) return false;
  if (first === 0xf0 && second < 0x90) return false;
  if (first === 0xf4 && second >= 0x90) return false;
  for (let i = 2; i < length; i += 1) {
    if (!isContinuation(bytes[start + i]!)) return false;
  }
  return true;
}

/**
 * A bounded UTF-8 stream accumulator.
 *
 * `maxBytes` bounds the final rendered text, including its omission marker.
 * The source byte count remains exact even after the retained head/tail is
 * full. `finish` freezes and memoizes its result; late pushes are rejected.
 */
export class BoundedTextAccumulator {
  private readonly maxBytes: number;
  private readonly direction: BoundedTextDirection;
  private readonly marker: BoundedTextMarker | undefined;
  private readonly chunks: Buffer[] = [];
  private chunkStart = 0;
  private pending: number[] = [];
  private sourceBytes = 0;
  private retainedBytesValue = 0;
  private sourceTruncated = false;
  private finishedResult: BoundedText | null = null;

  constructor(options: BoundedTextAccumulatorOptions) {
    assertLimit(options.maxBytes);
    this.maxBytes = options.maxBytes;
    this.direction = options.direction ?? "head";
    this.marker = options.marker;
  }

  push(chunk: string | Uint8Array): void {
    if (this.finishedResult) throw new Error("bounded text accumulator is already finished");
    if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) {
      throw new TypeError("bounded text chunks must be strings or Uint8Array values");
    }
    const isString = typeof chunk === "string";
    const bytes = isString ? Buffer.from(chunk, "utf8") : chunk;
    if (bytes.byteLength === 0) return;
    this.sourceBytes += bytes.byteLength;
    if (this.direction === "head" && this.retainedBytesValue >= this.maxBytes) {
      this.sourceTruncated = true;
      return;
    }
    // JavaScript strings encode cleanly to complete UTF-8 via Buffer.from,
    // including unpaired surrogate replacement. When no partial sequence is
    // pending, the entire encoded buffer is valid UTF-8 without byte scanning.
    if (isString && this.pending.length === 0) {
      this.acceptValidSlice(bytes, false);
      return;
    }
    let pos = 0;
    while (pos < bytes.byteLength && this.pending.length > 0) {
      this.consumeByte(bytes[pos]!);
      pos += 1;
    }
    if (pos >= bytes.byteLength) return;
    if (this.direction === "head" && this.retainedBytesValue >= this.maxBytes) {
      this.sourceTruncated = true;
      return;
    }
    while (pos < bytes.byteLength) {
      let validEnd = pos;
      while (validEnd < bytes.byteLength) {
        const b = bytes[validEnd]!;
        if (b <= 0x7f) {
          validEnd += 1;
          continue;
        }
        const len = expectedUtf8Length(b);
        if (len === 0 || validEnd + len > bytes.byteLength || !isValidUtf8Slice(bytes, validEnd, len)) break;
        validEnd += len;
      }
      if (validEnd > pos) {
        this.acceptValidSlice(bytes.subarray(pos, validEnd), true);
        pos = validEnd;
        if (this.direction === "head" && this.retainedBytesValue >= this.maxBytes) {
          if (pos < bytes.byteLength) this.sourceTruncated = true;
          return;
        }
        continue;
      }
      this.consumeByte(bytes[pos]!);
      pos += 1;
    }
  }

  finish(state: CompletionState = "complete"): BoundedText {
    if (this.finishedResult) return this.finishedResult;
    assertCompletionState(state);
    if (this.pending.length > 0) {
      this.pending = [];
      this.sourceTruncated = true;
    }

    const needsMarker = this.sourceTruncated || state !== "complete";
    const sourceBody = this.retainedBytesValue === 0
      ? Buffer.alloc(0)
      : this.chunkStart === 0 && this.chunks.length === 1
        ? this.chunks[0]!
        : Buffer.concat(this.chunks.slice(this.chunkStart), this.retainedBytesValue);
    const markerDetails = (retainedBytes: number): BoundedTextMarkerDetails => ({
      state,
      inputBytes: this.sourceBytes,
      retainedBytes,
      omittedBytes: Math.max(0, this.sourceBytes - retainedBytes),
      limitBytes: this.maxBytes,
      direction: this.direction,
    });
    const markerFor = (details: BoundedTextMarkerDetails): string => {
      const rawMarker = typeof this.marker === "function"
        ? this.marker(details)
        : this.marker ?? defaultMarker(state);
      return String(rawMarker);
    };

    let marker = needsMarker && this.maxBytes > 0
      ? markerFor(markerDetails(this.retainedBytesValue))
      : "";
    let fitted = fitText(sourceBody, this.direction, this.maxBytes, marker);
    if (needsMarker && typeof this.marker === "function" && this.maxBytes > 0) {
      // Marker size can depend on omittedBytes (for example, a continuation
      // hint that includes a count). Iterate to a fixed point so the callback
      // sees the same final accounting that the rendered result exposes.
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const nextMarker = markerFor(markerDetails(fitted.bodyBytes));
        const nextFitted = fitText(sourceBody, this.direction, this.maxBytes, nextMarker);
        const stable = nextMarker === marker &&
          nextFitted.bodyBytes === fitted.bodyBytes &&
          Buffer.from(nextFitted.markerBytes).equals(Buffer.from(fitted.markerBytes));
        marker = nextMarker;
        fitted = nextFitted;
        if (stable) break;
      }
    }

    const { body, bodyBytes, markerBytes } = fitted;

    const bodyText = body.toString("utf8");
    const markerText = Buffer.from(markerBytes).toString("utf8");
    const text = bodyText && markerText ? `${bodyText}\n${markerText}` : bodyText || markerText;
    const result: BoundedText = Object.freeze({
      text,
      state,
      direction: this.direction,
      limitBytes: this.maxBytes,
      inputBytes: this.sourceBytes,
      retainedBytes: bodyBytes,
      omittedBytes: Math.max(0, this.sourceBytes - bodyBytes),
      outputBytes: Buffer.byteLength(text, "utf8"),
      truncated: this.sourceTruncated || state !== "complete" || bodyBytes < this.retainedBytesValue,
    });
    this.finishedResult = result;
    return result;
  }

  private consumeByte(byte: number): void {
    if (this.pending.length === 0) {
      const length = expectedUtf8Length(byte);
      if (length === 1) {
        this.acceptValidSlice(Buffer.from([byte]), false);
      } else if (length > 1) {
        this.pending.push(byte);
      } else {
        this.sourceTruncated = true;
      }
      return;
    }

    if (isContinuation(byte)) {
      this.pending.push(byte);
      const expected = expectedUtf8Length(this.pending[0]!);
      if (this.pending.length === expected) {
        const sequence = this.pending;
        this.pending = [];
        if (isValidUtf8Sequence(sequence)) this.acceptValidSlice(Buffer.from(sequence), false);
        else this.sourceTruncated = true;
      }
      return;
    }

    // The pending sequence was malformed or ended before this byte. Drop it
    // as omitted data, then process the current byte as a new sequence.
    this.pending = [];
    this.sourceTruncated = true;
    this.consumeByte(byte);
  }

  private acceptValidSlice(slice: Uint8Array, copy: boolean): void {
    if (slice.byteLength === 0) return;
    if (this.direction === "head") {
      const avail = this.maxBytes - this.retainedBytesValue;
      if (avail <= 0) {
        this.sourceTruncated = true;
        return;
      }
      if (slice.byteLength <= avail) {
        this.chunks.push(copy ? Buffer.from(slice) : Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength));
        this.retainedBytesValue += slice.byteLength;
        return;
      }
      // Preserve exact per-code-point fit semantics at the capacity edge.
      let pos = 0;
      let prefixEnd = 0;
      while (pos < slice.byteLength) {
        const len = expectedUtf8Length(slice[pos]!);
        if (len === 0) break;
        if (this.retainedBytesValue + (prefixEnd - 0) + len <= this.maxBytes && slice.byteLength >= pos + len) {
          prefixEnd = pos + len;
          pos += len;
          continue;
        }
        break;
      }
      if (prefixEnd > 0) {
        this.chunks.push(Buffer.from(slice.subarray(0, prefixEnd)));
        this.retainedBytesValue += prefixEnd;
      }
      this.sourceTruncated = true;
      // Handle a smaller trailing code point fitting after an oversized multibyte sequence.
      for (let i = pos; i < slice.byteLength; ) {
        const len = expectedUtf8Length(slice[i]!);
        if (len === 0 || i + len > slice.byteLength) break;
        const left = this.maxBytes - this.retainedBytesValue;
        if (left <= 0) break;
        if (len <= left) {
          this.chunks.push(Buffer.from(slice.subarray(i, i + len)));
          this.retainedBytesValue += len;
        }
        i += len;
      }
      return;
    }

    const retained = slice.byteLength > this.maxBytes
      ? (() => {
          this.sourceTruncated = true;
          this.chunks.length = 0;
          this.chunkStart = 0;
          this.retainedBytesValue = 0;
          let start = slice.byteLength - this.maxBytes;
          while (start < slice.byteLength && isContinuation(slice[start]!)) start += 1;
          return slice.subarray(start);
        })()
      : slice;
    if (retained.byteLength === 0) return;
    this.chunks.push(copy || retained !== slice ? Buffer.from(retained) : Buffer.from(retained.buffer, retained.byteOffset, retained.byteLength));
    this.retainedBytesValue += retained.byteLength;
    while (this.retainedBytesValue > this.maxBytes && this.chunkStart < this.chunks.length) {
      const first = this.chunks[this.chunkStart]!;
      const excess = this.retainedBytesValue - this.maxBytes;
      if (first.byteLength <= excess) {
        this.retainedBytesValue -= first.byteLength;
        this.chunkStart += 1;
        this.sourceTruncated = true;
      } else {
        let cut = excess;
        while (cut < first.byteLength && isContinuation(first[cut]!)) cut += 1;
        if (cut >= first.byteLength) {
          this.retainedBytesValue -= first.byteLength;
          this.chunkStart += 1;
        } else {
          this.chunks[this.chunkStart] = first.subarray(cut);
          this.retainedBytesValue -= cut;
        }
        this.sourceTruncated = true;
        break;
      }
    }
    if (this.chunkStart > 64 && this.chunkStart * 2 > this.chunks.length) {
      this.chunks.splice(0, this.chunkStart);
      this.chunkStart = 0;
    }
  }
}

export function boundText(input: string | Uint8Array, options: BoundedTextOptions): BoundedText {
  const accumulator = new BoundedTextAccumulator(options);
  accumulator.push(input);
  return accumulator.finish(options.state ?? "complete");
}

type BoundedToolResultOptions = BoundedTextOptions & {
  isError: boolean;
};

export function boundedToolResult(
  input: string | Uint8Array,
  options: BoundedToolResultOptions,
): BoundedToolResult {
  // Unlike a failed byte stream, a tool failure supplies a complete error
  // message. Bound those bytes normally; keep execution state independent.
  const text = boundText(input, options.state === "failed" ? { ...options, state: "complete" } : options);
  return Object.freeze({
    ...text,
    state: options.state ?? text.state,
    content: text.text,
    isError: options.isError,
  });
}

type BoundedResponseBodyReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel?(reason?: unknown): Promise<void> | void;
  releaseLock?(): void;
};

type BoundedResponseBodyLike = {
  body?: {
    getReader(): BoundedResponseBodyReader;
  } | null;
  headers?: {
    get(name: string): string | null | undefined;
  };
  status?: number;
};

type BoundedResponseBodyResult = BoundedText & Readonly<{
  /** The validated Content-Length, or null when the total was not declared safely. */
  contentLength: number | null;
  /** Whether inputBytes is a trusted total rather than only observed stream bytes. */
  inputBytesKnown: boolean;
}>;

function readContentLength(response: BoundedResponseBodyLike): number | null {
  let raw: string | null | undefined;
  try {
    raw = response.headers?.get("content-length");
  } catch {
    return null;
  }
  if (typeof raw !== "string") return null;
  const normalized = raw.trim();
  if (!/^\d+$/.test(normalized)) return null;
  const length = Number(normalized);
  return Number.isSafeInteger(length) ? length : null;
}

function hasKnownEmptyBody(response: BoundedResponseBodyLike, contentLength: number | null): boolean {
  if (contentLength === 0) return true;
  if (contentLength !== null) return false;
  return response.status === 204 || response.status === 205 || response.status === 304;
}

function responseResult(
  result: BoundedText,
  contentLength: number | null,
  inputBytesKnown: boolean,
  forceTruncated = false,
): BoundedResponseBodyResult {
  const inputBytes = inputBytesKnown && contentLength !== null ? contentLength : result.inputBytes;
  const omittedBytes = inputBytesKnown && contentLength !== null
    ? Math.max(0, contentLength - result.retainedBytes)
    : result.omittedBytes;
  return Object.freeze({
    ...result,
    inputBytes,
    omittedBytes,
    truncated: result.truncated || forceTruncated || omittedBytes > 0,
    contentLength,
    inputBytesKnown,
  });
}

/**
 * Read an HTTP response body without invoking an unbounded body convenience
 * method. The stream is retained only through BoundedTextAccumulator. In the
 * default head direction, the reader is cancelled as soon as the raw stream
 * has crossed maxBytes; callers can therefore use this for both success and
 * error responses without first materializing an untrusted body.
 *
 * This is the canonical bounder for fetch-Response reads (provider and rates
 * bodies, #210). MCP HTTP runs on node:http streams, which expose no Response
 * body reader; its stream-based counterpart is readCappedBody in
 * mcp/client.ts, with the same fail-closed contract in throwing form.
 *
 * A valid Content-Length supplies the total byte count even when cancellation
 * happens after only a prefix. Missing or unsafe lengths are simply treated
 * as unknown while a stream is available. If there is no stream, the helper
 * fails closed unless the response is provably empty (zero Content-Length or
 * an HTTP status that forbids a body); it never falls back to text(), json(),
 * or arrayBuffer().
 */
export async function readBoundedResponseBody(
  response: BoundedResponseBodyLike,
  options: BoundedTextOptions,
): Promise<BoundedResponseBodyResult> {
  const contentLength = readContentLength(response);
  let markerInputBytes = contentLength;
  const markerCallback = options.marker;
  const marker = typeof markerCallback === "function"
    ? (details: BoundedTextMarkerDetails): string => {
      const inputBytes = markerInputBytes ?? details.inputBytes;
      return markerCallback({
        ...details,
        inputBytes,
        omittedBytes: Math.max(0, inputBytes - details.retainedBytes),
      });
    }
    : options.marker;
  const accumulator = new BoundedTextAccumulator({
    maxBytes: options.maxBytes,
    direction: options.direction,
    marker,
  });

  const body = response.body;
  if (!body) {
    if (hasKnownEmptyBody(response, contentLength)) {
      return responseResult(
        accumulator.finish(options.state ?? "complete"),
        contentLength,
        contentLength !== null,
      );
    }
    // A declared non-zero body without a stream cannot be safely recovered;
    // do not call any potentially unbounded Response convenience method.
    return responseResult(
      accumulator.finish("failed"),
      contentLength,
      contentLength !== null,
      true,
    );
  }

  let observedBytes = 0;
  let capReached = false;
  let failed = false;
  let reader: BoundedResponseBodyReader | null = null;
  try {
    reader = body.getReader();
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (!(next.value instanceof Uint8Array)) throw new TypeError("response body reader returned a non-byte chunk");
      observedBytes += next.value.byteLength;
      accumulator.push(next.value);
      // Tail retention must see the whole stream. Head retention can release
      // the reader immediately after the first over-limit chunk.
      if ((options.direction ?? "head") === "head" && observedBytes > options.maxBytes) {
        capReached = true;
        if (typeof reader.cancel === "function") await reader.cancel("bounded response body limit reached");
        break;
      }
    }
  } catch {
    failed = true;
  } finally {
    try {
      reader?.releaseLock?.();
    } catch {
      // Releasing a disturbed reader must not discard the bounded result.
    }
  }

  let inputBytesKnown = contentLength !== null;
  if (contentLength !== null && observedBytes > contentLength) {
    // The header cannot describe the observed stream; retain exact observed
    // accounting and avoid presenting the declaration as authoritative.
    markerInputBytes = observedBytes;
    inputBytesKnown = false;
    failed = true;
  }
  const expectedBytesMissing = contentLength !== null && !capReached && observedBytes < contentLength;
  if (expectedBytesMissing) failed = true;
  const state = failed ? "failed" : options.state ?? "complete";
  const result = accumulator.finish(state);
  return responseResult(result, contentLength, inputBytesKnown, capReached || expectedBytesMissing);
}

export type ToolTextResult = BoundedToolResult & {
  continuation?: string | McpContinuation | null;
  repro?: string | null;
  stdout?: BoundedText;
  stderr?: BoundedText;
  exitCode?: number | null;
  signal?: string | null;
};

/** A tool may attach one durably stored observation, separate from bounded text. */
export type ToolOutput = ToolTextResult & { image?: ImageRef };

export type ToolResultContent = string | Array<
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "file"; name: string; media_type: string } }
>;

/** Pixel bytes belong in the image store, never the durable tool envelope. */
export function toolResultContent(output: ToolOutput): ToolResultContent {
  if (output.image === undefined) return output.content;
  const image = output.image;
  if (!isRecord(image) || typeof image.name !== "string" || !STORED_IMAGE_NAME.test(image.name) ||
      typeof image.mediaType !== "string" || !isAllowedMediaType(image.mediaType) ||
      mediaTypeOfName(image.name) !== image.mediaType) {
    throw new Error("Tool observation requires a stored image reference with matching media type");
  }
  return [
    { type: "text", text: output.content },
    { type: "image", source: { type: "file", name: image.name, media_type: image.mediaType } },
  ];
}

/** Text-only surfaces show an image marker; they never stringify pixel sources. */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part): string[] => {
    if (typeof part === "string") return [part];
    if (!isRecord(part)) return [];
    if (part.type === "image") return ["[image]"];
    return typeof part.text === "string" ? [part.text] : [];
  }).join("\n");
}

export function genericToolText(content: string, isError: boolean): ToolTextResult {
  return boundedToolResult(content, {
    maxBytes: GREP_BYTE_CAP,
    direction: "head",
    marker: isError ? "" : "[output truncated — re-run the tool for the rest]",
    state: isError ? "failed" : "complete",
    isError,
  });
}

/** Render an actionable continuation even when the operation itself was
 * complete but its page/result was intentionally shortened (for example the
 * 200-entry glob page). */
export function logicalToolText(
  content: string,
  opts: {
    maxBytes: number;
    state: CompletionState;
    isError: boolean;
    marker?: string | null;
    repro?: string | null;
    forceMarker?: boolean;
    continuation?: string | McpContinuation | null;
  },
): ToolTextResult {
  const marker = opts.marker === undefined
    ? "[output truncated — re-run the tool for the rest]"
    : opts.marker ?? "";
  if (!opts.forceMarker || !marker) {
    const result = boundedToolResult(content, {
      maxBytes: opts.maxBytes,
      direction: "head",
      marker,
      state: opts.state,
      isError: opts.isError,
    });
    return Object.freeze({
      ...result,
      continuation: opts.continuation ?? (result.truncated && marker ? marker : null),
      repro: opts.repro ?? null,
    });
  }
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const bodyLimit = Math.max(0, opts.maxBytes - markerBytes - 1);
  const body = boundedToolResult(content, {
    maxBytes: bodyLimit,
    direction: "head",
    marker: "",
    state: opts.state,
    isError: opts.isError,
  });
  const combined = body.content ? `${body.content}\n${marker}` : marker;
  const final = boundedToolResult(combined, {
    maxBytes: opts.maxBytes,
    direction: "head",
    marker: "",
    state: opts.state,
    isError: opts.isError,
  });
  return Object.freeze({
    ...final,
    truncated: true,
    continuation: opts.continuation ?? marker,
    repro: opts.repro ?? null,
  });
}
