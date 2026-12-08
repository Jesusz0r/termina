/**
 * Live localhost Web Preview and visual inspector.
 *
 * This module owns the native view lifecycle: one WebContentsView per
 * preview tab, an isolated in-memory session per project (permissions denied,
 * navigation restricted to localhost), a bounded error buffer, the element
 * inspector handshake, PNG capture, and delivery of a staged selection to a
 * terminal.
 *
 * Electron stays behind WebPreviewDeps: unit tests drive fake views, sessions
 * and IPC, and electron/main.ts supplies the production adapters. Nothing
 * here touches the app BrowserWindow beyond the injected contentView.
 */
import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PENDING_IMAGES } from "../agent-core/host.js";
import { isRecord } from "../shared/guards.js";
import type {
  WebPreviewBounds,
  WebPreviewOpenResult,
  WebPreviewPickedElement,
  WebPreviewSendResult,
  WebPreviewState,
} from "../shared/types.js";
import {
  formatPreviewErrorLine,
  formatPreviewSelectionDraft,
  isAllowedPreviewUrl,
  MAX_PREVIEW_ERRORS,
  normalizePreviewUrl,
  sanitizePreviewText,
  scalePreviewBounds,
} from "../shared/web-preview.js";

/** Hard cap on concurrently open preview views. */
export const MAX_OPEN_PREVIEWS = 8;

export interface WebPreviewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The small native-image surface the capture path uses. */
export interface WebPreviewImage {
  toPNG(): Buffer;
  getSize(): { width: number; height: number };
}

/** The preview page's webContents, structurally typed. */
export interface WebPreviewWebContents {
  readonly id: number;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  removeListener(event: string, listener: (...args: unknown[]) => void): void;
  loadURL(url: string): Promise<void>;
  reload(): void;
  capturePage(rect?: WebPreviewRect): Promise<WebPreviewImage>;
  send(channel: string, ...args: unknown[]): void;
  close(): void;
}

/** A WebContentsView: a child of the window content view plus its webContents. */
export interface WebPreviewView {
  readonly webContents: WebPreviewWebContents;
  setVisible(visible: boolean): void;
  setBounds(bounds: WebPreviewRect): void;
}

/** The app window surface the preview attaches to. */
export interface WebPreviewWindow {
  readonly contentView: {
    addChildView(view: WebPreviewView): void;
    removeChildView(view: WebPreviewView): void;
  };
  readonly webContents: {
    getZoomFactor(): number;
  };
}

export interface WebPreviewRequestDetails {
  readonly url: string;
  readonly statusCode: number;
  readonly webContentsId?: number;
}

/** One isolated session partition (never persistent). */
export interface WebPreviewSession {
  setPermissionRequestHandler(
    handler: ((webContents: unknown, permission: string, callback: (granted: boolean) => void) => void) | null,
  ): void;
  setPermissionCheckHandler(handler: ((webContents: unknown, permission: string) => boolean) | null): void;
  readonly webRequest: {
    onCompleted(filter: { urls: string[] }, listener: (details: WebPreviewRequestDetails) => void): void;
  };
}

export interface WebPreviewIpcEvent {
  readonly sender: { readonly id: number };
}

export type WebPreviewIpcListener = (event: WebPreviewIpcEvent, ...args: unknown[]) => void;

export interface WebPreviewIpcMain {
  on(channel: string, listener: WebPreviewIpcListener): void;
  removeListener(channel: string, listener: WebPreviewIpcListener): void;
}

/** What main knows about a terminal that could receive visual context. */
export interface WebPreviewTerminalTarget {
  kind: "agent" | "external-cli" | "shell";
  busy: boolean;
  blocked: boolean;
  /** Non-null only for a persistent agent session that can receive images. */
  sessionFile: string | null;
  pendingImageCount: number;
}

export interface WebPreviewDeps {
  /** In-memory partition for one project (`session.fromPartition`). */
  sessionForPartition(partition: string): WebPreviewSession;
  /** Production builds a WebContentsView with sandboxed webPreferences. */
  createView(opts: { preload: string; session: WebPreviewSession }): WebPreviewView;
  ipcMain: WebPreviewIpcMain;
  emitState(state: WebPreviewState): void;
  emitPicked(picked: WebPreviewPickedElement): void;
  getTerminalDeliveryTarget(terminalId: string): WebPreviewTerminalTarget | null;
  attachAgentImage(
    terminalId: string,
    png: Buffer,
    mediaType: "image/png",
  ): Promise<{ ok: boolean; error?: string }>;
  writeTerminal(
    terminalId: string,
    data: string,
  ): { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
  /** Private directory for external-CLI screenshots (defaults to tmpdir()). */
  tempDir?(): string;
  randomId?(): string;
}

export interface WebPreviewManagerOptions {
  window: WebPreviewWindow;
  preloadPath: string;
  deps: WebPreviewDeps;
}

interface PreviewSelection {
  payload: { selector: string; tag: string; text: string; rect: WebPreviewRect; url: string };
  /** Null when capture failed; the text draft can still be inspected. */
  png: Buffer | null;
}

interface PreviewEntry {
  readonly id: string;
  readonly projectId: string;
  readonly view: WebPreviewView;
  readonly errors: string[];
  readonly listeners: Array<{ event: string; listener: (...args: unknown[]) => void }>;
  url: string;
  title: string;
  loading: boolean;
  inspecting: boolean;
  visible: boolean;
  bounds: WebPreviewRect;
  selection: PreviewSelection | null;
}

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Clamp a page rect into the view before cropping a capture. */
function clampCrop(rect: WebPreviewRect, bounds: WebPreviewRect): WebPreviewRect {
  const x = clampInteger(rect.x, 0, bounds.width);
  const y = clampInteger(rect.y, 0, bounds.height);
  const width = clampInteger(rect.width, 0, bounds.width - x);
  const height = clampInteger(rect.height, 0, bounds.height - y);
  return { x, y, width, height };
}

function readRect(value: unknown): WebPreviewRect | null {
  if (!isRecord(value)) return null;
  const { x, y, width, height } = value;
  if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number") {
    return null;
  }
  return { x, y, width, height };
}

function preventEventDefault(event: unknown): void {
  if (!isRecord(event)) return;
  const preventDefault = event.preventDefault;
  if (typeof preventDefault === "function") preventDefault.call(event);
}

/** Electron passes the URL both on the event object and as a legacy argument. */
function navigationUrl(args: readonly unknown[]): string | null {
  const first = args[0];
  if (isRecord(first) && typeof first.url === "string") return first.url;
  const second = args[1];
  return typeof second === "string" ? second : null;
}

/** Console errors from either the details-object or legacy positional shape. */
function readConsoleError(args: readonly unknown[]): { message: string; url?: string } | null {
  const details = args[0];
  let isError = false;
  let message = "";
  let source: string | undefined;
  if (isRecord(details)) {
    const level = details.level;
    isError = level === "error" || (typeof level === "number" && level >= 3);
    if (typeof details.message === "string") message = details.message;
    if (typeof details.sourceId === "string") source = details.sourceId;
  }
  const legacyLevel = args[1];
  if (typeof legacyLevel === "number" && legacyLevel >= 3) isError = true;
  if (!message && typeof args[2] === "string") message = args[2];
  if (!source && typeof args[4] === "string") source = args[4];
  if (!isError) return null;
  const url = source && /^https?:/i.test(source) ? source : undefined;
  return { message: message || "Console error", ...(url ? { url } : {}) };
}

function readPickedPayload(
  value: unknown,
): { selector: string; tag: string; text: string; rect: WebPreviewRect } | null {
  if (!isRecord(value)) return null;
  const selector = typeof value.selector === "string" ? value.selector : "";
  const tag = typeof value.tag === "string" ? value.tag : "";
  const text = typeof value.text === "string" ? value.text : "";
  const rect = readRect(value.rect);
  if (!selector || !tag || !rect) return null;
  return { selector, tag, text, rect };
}

async function writeToTerminal(
  deps: WebPreviewDeps,
  terminalId: string,
  data: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    return await deps.writeTerminal(terminalId, data);
  } catch {
    return { ok: false, error: "Could not write to the terminal" };
  }
}

export class WebPreviewManager {
  private readonly window: WebPreviewWindow;
  private readonly preloadPath: string;
  private readonly deps: WebPreviewDeps;
  private readonly previews = new Map<string, PreviewEntry>();
  private readonly byWebContentsId = new Map<number, PreviewEntry>();
  /** Partitions that already have deny-all handlers and the error listener. */
  private readonly configuredPartitions = new Set<string>();
  /** External-CLI screenshots retained until dispose(). */
  private readonly tempImages = new Set<string>();
  private readonly onPicked: WebPreviewIpcListener;
  private readonly onCancelInspect: WebPreviewIpcListener;
  private disposed = false;

  constructor(options: WebPreviewManagerOptions) {
    this.window = options.window;
    this.preloadPath = options.preloadPath;
    this.deps = options.deps;
    this.onPicked = (event, ...args) => {
      const entry = this.byWebContentsId.get(event.sender.id);
      if (!entry || !entry.inspecting || this.disposed) return;
      const payload = readPickedPayload(args[0]);
      if (!payload) return;
      entry.inspecting = false;
      void this.capturePicked(entry, payload);
    };
    this.onCancelInspect = (event) => {
      const entry = this.byWebContentsId.get(event.sender.id);
      if (!entry || !entry.inspecting || this.disposed) return;
      entry.inspecting = false;
      this.emitState(entry);
    };
    this.deps.ipcMain.on("preview-view:picked", this.onPicked);
    this.deps.ipcMain.on("preview-view:cancel-inspect", this.onCancelInspect);
  }

  /** Open one preview for a project. The URL must be a localhost http(s) URL. */
  async open(projectId: string, rawUrl: string): Promise<WebPreviewOpenResult> {
    if (this.disposed) return { ok: false, error: "Web Preview is unavailable" };
    if (!projectId) return { ok: false, error: "Open a project first" };
    const normalized = normalizePreviewUrl(rawUrl);
    if (!normalized.ok) return normalized;
    if (this.previews.size >= MAX_OPEN_PREVIEWS) {
      return { ok: false, error: `Close a preview tab first (limit ${MAX_OPEN_PREVIEWS})` };
    }

    const partition = `termina-preview:${projectId}`;
    const session = this.deps.sessionForPartition(partition);
    this.configureSession(partition, session);

    let view: WebPreviewView;
    try {
      view = this.deps.createView({ preload: this.preloadPath, session });
    } catch {
      return { ok: false, error: "Could not create the preview" };
    }

    const id = this.deps.randomId?.() ?? randomUUID();
    const entry: PreviewEntry = {
      id,
      projectId,
      view,
      errors: [],
      listeners: [],
      url: normalized.url,
      title: "",
      loading: true,
      inspecting: false,
      visible: false,
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      selection: null,
    };

    try {
      this.window.contentView.addChildView(view);
    } catch {
      try {
        view.webContents.close();
      } catch {
        /* the view never became live */
      }
      return { ok: false, error: "The application window is not available" };
    }
    view.setVisible(false);
    view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    this.previews.set(id, entry);
    this.byWebContentsId.set(view.webContents.id, entry);
    this.installViewEvents(entry);
    this.emitState(entry);

    // Fire-and-forget: the tab appears immediately and failures land in the
    // bounded error buffer instead of blocking the IPC call.
    void view.webContents.loadURL(normalized.url).catch(() => {
      if (!this.previews.has(id)) return;
      entry.loading = false;
      this.pushError(
        entry,
        formatPreviewErrorLine({ source: "load", message: `Could not load ${normalized.displayUrl}`, url: normalized.url }),
      );
    });

    return { ok: true, previewId: id, url: normalized.url };
  }

  /** Position the native view; at most one preview is visible at a time. */
  setBounds(previewId: string, bounds: WebPreviewBounds): void {
    const entry = this.previews.get(previewId);
    if (!entry || this.disposed) return;
    const scaled = scalePreviewBounds(bounds, this.window.webContents.getZoomFactor());
    if (!bounds.visible || scaled.width < 1 || scaled.height < 1) {
      entry.view.setVisible(false);
      entry.visible = false;
      return;
    }
    for (const other of this.previews.values()) {
      if (other !== entry && other.visible) {
        other.view.setVisible(false);
        other.visible = false;
      }
    }
    entry.bounds = scaled;
    entry.view.setBounds(scaled);
    entry.view.setVisible(true);
    entry.visible = true;
  }

  /** Toggle the inspector overlay inside the preview page. */
  setInspect(previewId: string, enabled: boolean): { ok: boolean; error?: string } {
    const entry = this.previews.get(previewId);
    if (!entry || this.disposed) return { ok: false, error: "Preview is closed" };
    try {
      entry.view.webContents.send("preview-view:set-inspect", enabled);
    } catch {
      return { ok: false, error: "The preview page is not available" };
    }
    entry.inspecting = enabled;
    this.emitState(entry);
    return { ok: true };
  }

  async navigate(previewId: string, rawUrl: string): Promise<{ ok: boolean; url?: string; error?: string }> {
    const entry = this.previews.get(previewId);
    if (!entry || this.disposed) return { ok: false, error: "Preview is closed" };
    const normalized = normalizePreviewUrl(rawUrl);
    if (!normalized.ok) return normalized;
    entry.url = normalized.url;
    entry.loading = true;
    this.emitState(entry);
    try {
      await entry.view.webContents.loadURL(normalized.url);
      return { ok: true, url: normalized.url };
    } catch {
      entry.loading = false;
      this.pushError(
        entry,
        formatPreviewErrorLine({ source: "load", message: `Could not load ${normalized.displayUrl}`, url: normalized.url }),
      );
      return { ok: false, error: `Could not load ${normalized.displayUrl}` };
    }
  }

  reload(previewId: string): { ok: boolean; error?: string } {
    const entry = this.previews.get(previewId);
    if (!entry || this.disposed) return { ok: false, error: "Preview is closed" };
    try {
      entry.view.webContents.reload();
      return { ok: true };
    } catch {
      return { ok: false, error: "Could not reload the preview" };
    }
  }

  /** Destroy one preview view and its webContents. */
  close(previewId: string): void {
    const entry = this.previews.get(previewId);
    if (!entry) return;
    this.previews.delete(previewId);
    this.byWebContentsId.delete(entry.view.webContents.id);
    for (const { event, listener } of entry.listeners) {
      try {
        entry.view.webContents.removeListener(event, listener);
      } catch {
        /* the webContents may already be gone */
      }
    }
    try {
      this.window.contentView.removeChildView(entry.view);
    } catch {
      /* the window may already be gone */
    }
    try {
      entry.view.webContents.close();
    } catch {
      /* already destroyed */
    }
  }

  closeProject(projectId: string): void {
    for (const [id, entry] of [...this.previews]) {
      if (entry.projectId === projectId) this.close(id);
    }
  }

  /**
   * Deliver the staged selection to a terminal. Agent tabs receive the PNG as
   * pending media plus a bracketed-paste draft; external CLIs receive a
   * private temp PNG path; plain shells are rejected.
   */
  async sendSelection(previewId: string, terminalId: string, note?: string): Promise<WebPreviewSendResult> {
    if (this.disposed) return { ok: false, attachedImage: false, error: "Web Preview is unavailable" };
    const entry = this.previews.get(previewId);
    if (!entry) return { ok: false, attachedImage: false, error: "Preview is closed" };
    const selection = entry.selection;
    if (!selection) return { ok: false, attachedImage: false, error: "Pick an element in the preview first" };
    if (!selection.png) {
      return { ok: false, attachedImage: false, error: "The screenshot is missing. Pick the element again." };
    }
    const target = this.deps.getTerminalDeliveryTarget(terminalId);
    if (!target) return { ok: false, attachedImage: false, error: "Select an active agent terminal to send visual context" };
    const safeNote = typeof note === "string" ? note : undefined;

    if (target.kind === "agent") {
      if (target.busy) {
        return { ok: false, attachedImage: false, error: "The agent is busy. Wait for it to finish or stop it, then send." };
      }
      if (target.blocked) {
        return { ok: false, attachedImage: false, error: "The agent is waiting for approval. Answer it, then send." };
      }
      if (target.sessionFile === null) {
        return { ok: false, attachedImage: false, error: "This agent session cannot receive images. Start a new agent terminal." };
      }
      if (target.pendingImageCount >= MAX_PENDING_IMAGES) {
        return {
          ok: false,
          attachedImage: false,
          error: `The agent already has ${MAX_PENDING_IMAGES} pending images. Send or clear them first.`,
        };
      }
      let attached: { ok: boolean; error?: string };
      try {
        attached = await this.deps.attachAgentImage(terminalId, selection.png, "image/png");
      } catch {
        return { ok: false, attachedImage: false, error: "Could not attach the screenshot" };
      }
      if (!attached.ok) {
        return { ok: false, attachedImage: false, error: attached.error ?? "Could not attach the screenshot" };
      }
      const draft = formatPreviewSelectionDraft({ ...selection.payload, note: safeNote, errors: entry.errors });
      // The trailing standalone paste-end refreshes AgentTui's pending-image
      // counter; no \r, so the draft is never auto-submitted.
      const written = await writeToTerminal(this.deps, terminalId, `\x1b[200~${draft}\x1b[201~\x1b[201~`);
      if (!written.ok) {
        return { ok: false, attachedImage: true, error: written.error ?? "Could not write the selection to the terminal" };
      }
      return { ok: true, attachedImage: true };
    }

    if (target.kind === "external-cli") {
      const dir = this.deps.tempDir?.() ?? tmpdir();
      const path = join(dir, `termina-preview-${this.deps.randomId?.() ?? randomUUID()}.png`);
      try {
        await writeFile(path, selection.png, { mode: 0o600, flag: "wx" });
      } catch {
        return { ok: false, attachedImage: false, error: "Could not save the screenshot for the terminal" };
      }
      this.tempImages.add(path);
      const draft = formatPreviewSelectionDraft({
        ...selection.payload,
        note: safeNote,
        imagePath: path,
        errors: entry.errors,
      });
      const written = await writeToTerminal(this.deps, terminalId, `\x1b[200~${draft}\x1b[201~`);
      if (!written.ok) {
        return { ok: false, attachedImage: false, error: written.error ?? "Could not write the selection to the terminal" };
      }
      return { ok: true, attachedImage: false };
    }

    return { ok: false, attachedImage: false, error: "Select an active agent terminal to send visual context" };
  }

  /** Close every preview, drop IPC listeners and prune temp screenshots. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const id of [...this.previews.keys()]) this.close(id);
    this.deps.ipcMain.removeListener("preview-view:picked", this.onPicked);
    this.deps.ipcMain.removeListener("preview-view:cancel-inspect", this.onCancelInspect);
    const temps = [...this.tempImages];
    this.tempImages.clear();
    await Promise.all(temps.map((path) => unlink(path).catch(() => {})));
  }

  private configureSession(partition: string, session: WebPreviewSession): void {
    if (this.configuredPartitions.has(partition)) return;
    this.configuredPartitions.add(partition);
    session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
    session.webRequest.onCompleted({ urls: ["http://*/*", "https://*/*"] }, (details) => {
      if (!Number.isFinite(details.statusCode) || details.statusCode < 400) return;
      if (details.webContentsId === undefined) return;
      const entry = this.byWebContentsId.get(details.webContentsId);
      if (!entry) return;
      this.pushError(
        entry,
        formatPreviewErrorLine({
          source: "network",
          message: "Request failed",
          url: details.url,
          statusCode: details.statusCode,
        }),
      );
    });
  }

  private installViewEvents(entry: PreviewEntry): void {
    const webContents = entry.view.webContents;
    webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    const listen = (event: string, listener: (...args: unknown[]) => void) => {
      webContents.on(event, listener);
      entry.listeners.push({ event, listener });
    };

    const blockForeignNavigation = (...args: unknown[]) => {
      const url = navigationUrl(args);
      if (url === null || isAllowedPreviewUrl(url)) return;
      preventEventDefault(args[0]);
    };
    listen("will-navigate", blockForeignNavigation);
    listen("will-redirect", blockForeignNavigation);
    listen("will-frame-navigate", blockForeignNavigation);

    listen("did-start-loading", () => {
      entry.loading = true;
      this.emitState(entry);
    });
    listen("did-stop-loading", () => {
      entry.loading = false;
      this.emitState(entry);
    });
    listen("page-title-updated", (...args) => {
      const title = args[1];
      if (typeof title !== "string") return;
      entry.title = sanitizePreviewText(title, 120);
      this.emitState(entry);
    });
    listen("did-navigate", (...args) => {
      // A new document has a fresh preload; the old inspector is gone.
      entry.inspecting = false;
      this.noteNavigated(entry, args[1]);
    });
    listen("did-navigate-in-page", (...args) => {
      if (args[2] === false) return;
      this.noteNavigated(entry, args[1]);
    });
    listen("did-fail-load", (...args) => {
      if (args[1] === -3) return; // ERR_ABORTED: a superseded load, not a failure
      const description = typeof args[2] === "string" ? args[2] : "Failed to load";
      const url = typeof args[3] === "string" ? args[3] : undefined;
      this.pushError(
        entry,
        formatPreviewErrorLine({ source: "load", message: description, ...(url ? { url } : {}) }),
      );
    });
    listen("console-message", (...args) => {
      const error = readConsoleError(args);
      if (!error) return;
      this.pushError(
        entry,
        formatPreviewErrorLine({ source: "console", message: error.message, ...(error.url ? { url: error.url } : {}) }),
      );
    });
  }

  private noteNavigated(entry: PreviewEntry, rawUrl: unknown): void {
    if (typeof rawUrl !== "string") return;
    const normalized = normalizePreviewUrl(rawUrl);
    if (!normalized.ok) return;
    entry.url = normalized.url;
    this.emitState(entry);
  }

  private async capturePicked(
    entry: PreviewEntry,
    payload: { selector: string; tag: string; text: string; rect: WebPreviewRect },
  ): Promise<void> {
    let png: Buffer | null = null;
    try {
      const crop = clampCrop(payload.rect, entry.bounds);
      const image =
        crop.width > 0 && crop.height > 0
          ? await entry.view.webContents.capturePage(crop)
          : await entry.view.webContents.capturePage();
      const bytes = image.toPNG();
      png = bytes.length > 0 ? Buffer.from(bytes) : null;
    } catch {
      this.pushError(entry, formatPreviewErrorLine({ source: "load", message: "Could not capture the selected element" }));
    }
    if (!this.previews.has(entry.id)) return;
    entry.selection = { payload: { ...payload, url: entry.url }, png };
    this.deps.emitPicked({
      previewId: entry.id,
      selector: payload.selector,
      tag: payload.tag,
      text: payload.text,
      rect: payload.rect,
      url: entry.url,
      hasScreenshot: png !== null,
    });
    this.emitState(entry);
  }

  private pushError(entry: PreviewEntry, line: string): void {
    entry.errors.push(line);
    while (entry.errors.length > MAX_PREVIEW_ERRORS) entry.errors.shift();
    this.emitState(entry);
  }

  private emitState(entry: PreviewEntry): void {
    if (this.disposed) return;
    this.deps.emitState({
      previewId: entry.id,
      projectId: entry.projectId,
      url: entry.url,
      title: entry.title,
      loading: entry.loading,
      errorCount: entry.errors.length,
      inspecting: entry.inspecting,
      canSend: entry.selection !== null,
      ...(entry.selection === null ? { sendHint: "Inspect an element to send visual context" } : {}),
    });
  }
}
