/**
 * Provider HTTP Retry-After wait.
 *
 * Pure: status + header + attempt → milliseconds or null. Used by the
 * live providerPost loop; not an auth-flow helper.
 * Extracted from agent-core/main.ts (issue #324).
 *
 * Network throws (Node undici `TypeError: fetch failed` and connect/socket
 * codes) share the same attempt budget as 503 without Retry-After.
 */
import { errorCode } from "../../shared/guards.ts";

const RETRY_STATUSES = new Set([408, 409, 429, 529, 500, 502, 503]);
const RETRY_AFTER_CAP_S = 10;
const RATE_LIMIT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;
const RATE_LIMIT_RETRY_AFTER_CAP_S = 30;

const NETWORK_RETRY_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT",
]);

const NETWORK_RETRY_NAMES = new Set([
  "ConnectTimeoutError",
  "HeadersTimeoutError",
  "BodyTimeoutError",
  "SocketError",
  "ConnectError",
]);

/** Milliseconds to wait, or null when this status/attempt must not retry. */
export function retryAfter(
  status: number,
  headers: { get(name: string): string | null },
  attempt: number,
): number | null {
  const shouldRetry = headers.get("x-should-retry")?.trim().toLowerCase();
  if (shouldRetry === "false") return null;
  if (shouldRetry !== "true" && !RETRY_STATUSES.has(status)) return null;
  const maxAttempts = status === 429 ? RATE_LIMIT_BACKOFF_MS.length : 2;
  if (attempt < 0 || attempt >= maxAttempts) return null;
  const capSeconds = status === 429 ? RATE_LIMIT_RETRY_AFTER_CAP_S : RETRY_AFTER_CAP_S;
  const rawMs = headers.get("retry-after-ms");
  if (rawMs !== null && rawMs.trim() !== "") {
    const ms = Number(rawMs);
    if (Number.isFinite(ms) && ms >= 0 && ms <= capSeconds * 1000) return Math.ceil(ms);
  }
  const raw = headers.get("retry-after");
  if (raw !== null && raw !== "") {
    const secs = Number(raw);
    if (Number.isInteger(secs) && secs >= 0 && secs <= capSeconds) return secs * 1000;
  }
  return status === 429 ? RATE_LIMIT_BACKOFF_MS[attempt]! : attempt === 0 ? 1_000 : 2_000;
}

/** Apply bounded negative jitter (up to -25%) for live retry sleeps. */
export function jitterRetryDelayMs(ms: number, random: () => number = Math.random): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  const r = Math.min(1, Math.max(0, random()));
  return Math.max(1, Math.round(ms * (1 - r * 0.25)));
}

function errorChain(error: unknown): unknown[] {
  const out: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current != null; depth++) {
    if (out.includes(current)) break;
    out.push(current);
    current = current && typeof current === "object" && "cause" in current
      ? (current as { cause: unknown }).cause
      : undefined;
  }
  return out;
}

function errorName(error: unknown): string {
  return error && typeof error === "object" && "name" in error && typeof error.name === "string"
    ? error.name
    : "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "";
}

function isAbortError(error: unknown): boolean {
  for (const item of errorChain(error)) {
    if (errorName(item) === "AbortError") return true;
    const message = errorMessage(item);
    if (message === "aborted" || message === "This operation was aborted") return true;
  }
  return false;
}

/**
 * True for a dropped provider dial/stream that is worth the same bounded
 * retry as HTTP 503. User abort is never retryable.
 */
export function isRetryableNetworkError(error: unknown): boolean {
  if (error == null || isAbortError(error)) return false;
  for (const item of errorChain(error)) {
    const code = errorCode(item);
    if (code && NETWORK_RETRY_CODES.has(code)) return true;
    if (NETWORK_RETRY_NAMES.has(errorName(item))) return true;
    if (errorName(item) === "TypeError" && errorMessage(item) === "fetch failed") return true;
  }
  return false;
}

/** Same wait budget as a 503 without Retry-After, or null when not retryable. */
export function retryNetworkAfter(error: unknown, attempt: number): number | null {
  if (!isRetryableNetworkError(error)) return null;
  return retryAfter(503, { get: () => null }, attempt);
}

/** Stable terminal/trace text; prefer errno over undici's bare "fetch failed". */
export function formatNetworkError(error: unknown): string {
  for (const item of errorChain(error)) {
    const code = errorCode(item);
    if (code && NETWORK_RETRY_CODES.has(code)) return `fetch failed: ${code}`;
  }
  for (const item of errorChain(error)) {
    const message = errorMessage(item);
    if (message && message !== "fetch failed") return `fetch failed: ${message}`;
  }
  return "fetch failed";
}
