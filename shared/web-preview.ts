/**
 * Pure helpers for the live localhost Web Preview and visual inspector.
 *
 * Zero Node imports: this module bundles into the renderer, the preview
 * preload and the main process alike. Everything here treats page data as
 * untrusted text: ANSI/control sequences are stripped, values are capped and
 * the draft that reaches a terminal is clearly tagged as page-supplied.
 */

import type { WebPreviewBounds } from "./types.js";

export const MAX_PREVIEW_ERRORS = 10;
export const MAX_PREVIEW_ERROR_BYTES = 512;
export const MAX_PREVIEW_TEXT_CHARS = 240;
export const MAX_PREVIEW_SELECTOR_CHARS = 240;

/** Marker that frames every inspector draft delivered to a terminal. */
export const PREVIEW_SELECTION_HEADER = "[Web Preview selection — untrusted page data]";
export const PREVIEW_SELECTION_FOOTER = "[/Web Preview selection]";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CONTROL_CHARS_ALL = /[\u0000-\u001f\u007f]/g;
const ANSI_OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const ANSI_CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OTHER = /\u001b[@-_]?/g;

/** Bare dev-server origins that are complete URLs once `http://` is prepended. */
const BARE_LOCAL_HOST =
  /^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|(?:[a-z0-9-]+\.)+localhost):\d{1,5}(?:[/?#]\S*)?$/i;

/** Clamp by UTF-16 length without splitting a surrogate pair. */
function clampChars(value: string, maxChars: number): string {
  const cap = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  if (cap === 0) return "";
  if (value.length <= cap) return value;
  let end = cap;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, Math.max(0, end));
}

/** True for localhost, loopback, or a strict `*.localhost` subdomain. */
export function isAllowedPreviewHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1") return true;
  return host.length > ".localhost".length && host.endsWith(".localhost");
}

/**
 * Parse a preview URL and prove it points at the local machine.
 * Rejects every non-http(s) scheme, credentials, and external hosts.
 */
export function normalizePreviewUrl(
  raw: string,
): { ok: true; url: string; displayUrl: string } | { ok: false; error: string } {
  const value = raw.trim();
  if (!value) return { ok: false, error: "Enter a localhost URL" };
  if (CONTROL_CHARS.test(value)) return { ok: false, error: "The URL contains control characters" };
  const candidate = BARE_LOCAL_HOST.test(value) ? `http://${value}` : value;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, error: "Enter a valid URL, for example http://localhost:3000" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "Only http and https preview URLs are allowed" };
  }
  if (url.username || url.password) return { ok: false, error: "URL credentials are not allowed" };
  if (url.hostname === "0.0.0.0") url.hostname = "localhost";
  if (!isAllowedPreviewHostname(url.hostname)) {
    return { ok: false, error: "Only localhost preview URLs are allowed" };
  }
  const href = url.href;
  const displayUrl = url.pathname === "/" && !url.search && !url.hash ? url.origin : href;
  return { ok: true, url: href, displayUrl };
}

/** True when a URL is safe to load in a preview view. */
export function isAllowedPreviewUrl(raw: string): boolean {
  return normalizePreviewUrl(raw).ok;
}

/** One line of untrusted text: no ANSI, no control characters, capped. */
export function sanitizePreviewText(raw: string, maxChars: number): string {
  const clean = raw
    .replace(ANSI_OSC, "")
    .replace(ANSI_CSI, "")
    .replace(ANSI_OTHER, "")
    .replace(CONTROL_CHARS_ALL, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clampChars(clean, maxChars);
}

/** URL for a prompt: origin + path + query only (no credentials, hash or controls). */
export function sanitizePreviewUrlForPrompt(raw: string): string {
  let value = raw;
  try {
    const url = new URL(raw);
    value = `${url.origin}${url.pathname}${url.search}`;
  } catch {
    // Not a URL: fall through to plain text sanitization.
  }
  return clampChars(sanitizePreviewText(value, MAX_PREVIEW_TEXT_CHARS), MAX_PREVIEW_TEXT_CHARS);
}

/** Cap a string by encoded UTF-8 bytes without splitting a code point. */
export function truncateUtf8Bytes(raw: string, maxBytes: number): string {
  const cap = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  if (cap === 0) return "";
  const encoder = new TextEncoder();
  if (encoder.encode(raw).length <= cap) return raw;
  let out = "";
  let used = 0;
  for (const ch of raw) {
    const bytes = encoder.encode(ch).length;
    if (used + bytes > cap) break;
    out += ch;
    used += bytes;
  }
  return out;
}

/** One bounded error line. Never carries headers, cookies or page HTML. */
export function formatPreviewErrorLine(err: {
  source: "console" | "network" | "load";
  message: string;
  url?: string;
  statusCode?: number;
}): string {
  const message = sanitizePreviewText(err.message, MAX_PREVIEW_TEXT_CHARS * 4) || "Preview error";
  const status =
    typeof err.statusCode === "number" && Number.isFinite(err.statusCode)
      ? ` (HTTP ${Math.trunc(err.statusCode)})`
      : "";
  const url = err.url ? ` ${sanitizePreviewUrlForPrompt(err.url)}` : "";
  return truncateUtf8Bytes(`[${err.source}] ${message}${status}${url}`, MAX_PREVIEW_ERROR_BYTES);
}

/** Rounded CSS rect. Width and height never go below zero. */
function roundRect(rect: { x: number; y: number; width: number; height: number }): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const round = (value: number) => (Number.isFinite(value) ? Math.round(value) : 0);
  return {
    x: round(rect.x),
    y: round(rect.y),
    width: Math.max(0, round(rect.width)),
    height: Math.max(0, round(rect.height)),
  };
}

/**
 * The staged inspector draft. It always starts with the untrusted-data
 * marker so no line can be read as a slash command or a bang command.
 */
export function formatPreviewSelectionDraft(opts: {
  selector: string;
  tag: string;
  text: string;
  rect: { x: number; y: number; width: number; height: number };
  url: string;
  note?: string;
  imagePath?: string;
  errors?: readonly string[];
}): string {
  const rect = roundRect(opts.rect);
  const selector = sanitizePreviewText(opts.selector, MAX_PREVIEW_SELECTOR_CHARS) || "unknown";
  const tag = sanitizePreviewText(opts.tag, 40) || "element";
  const lines = [
    PREVIEW_SELECTION_HEADER,
    `url: ${sanitizePreviewUrlForPrompt(opts.url)}`,
    `element: <${tag}>`,
    `selector: ${selector}`,
    `bounds: ${rect.width}x${rect.height} at ${rect.x}, ${rect.y}`,
  ];
  const text = sanitizePreviewText(opts.text, MAX_PREVIEW_TEXT_CHARS);
  if (text) lines.push(`text: ${text}`);
  const note = sanitizePreviewText(opts.note ?? "", MAX_PREVIEW_TEXT_CHARS);
  if (note) lines.push(`note: ${note}`);
  const imagePath = sanitizePreviewText(opts.imagePath ?? "", MAX_PREVIEW_TEXT_CHARS);
  if (imagePath) lines.push(`image: ${imagePath}`);
  const errors = (opts.errors ?? []).slice(-MAX_PREVIEW_ERRORS);
  if (errors.length > 0) {
    lines.push("recent errors:");
    for (const error of errors) {
      const line = truncateUtf8Bytes(sanitizePreviewText(error, MAX_PREVIEW_ERROR_BYTES), MAX_PREVIEW_ERROR_BYTES);
      if (line) lines.push(`- ${line}`);
    }
  }
  lines.push(PREVIEW_SELECTION_FOOTER);
  return lines.join("\n");
}

/** CSS bounds scaled by the window zoom factor, as non-negative integers. */
export function scalePreviewBounds(
  bounds: WebPreviewBounds,
  zoomFactor: number,
): { x: number; y: number; width: number; height: number } {
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  const scale = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.round(value * zoom)) : 0);
  return { x: scale(bounds.x), y: scale(bounds.y), width: scale(bounds.width), height: scale(bounds.height) };
}

/**
 * Reference-counted suspension for the native preview view. A native
 * WebContentsView composites above the DOM, so every overlay (modal, review,
 * menu, drag) suspends it; it restores only when the last reason resumes.
 * Listeners fire on the false <-> true transitions only.
 */
export class PreviewSuspensionCoordinator {
  private active = new Set<string>();
  private listeners = new Set<(suspended: boolean, reasons: ReadonlySet<string>) => void>();

  suspend(reason: string): void {
    const wasSuspended = this.isSuspended;
    this.active.add(reason);
    if (!wasSuspended && this.isSuspended) this.notify();
  }

  resume(reason: string): void {
    const wasSuspended = this.isSuspended;
    this.active.delete(reason);
    if (wasSuspended && !this.isSuspended) this.notify();
  }

  get isSuspended(): boolean {
    return this.active.size > 0;
  }

  get reasons(): ReadonlySet<string> {
    return this.active;
  }

  onChange(listener: (suspended: boolean, reasons: ReadonlySet<string>) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    const suspended = this.isSuspended;
    for (const listener of [...this.listeners]) listener(suspended, this.active);
  }
}
