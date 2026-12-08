import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { MAX_PENDING_IMAGES } from "../../../agent-core/host.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_OPEN_PREVIEWS,
  WebPreviewManager,
  type WebPreviewDeps,
  type WebPreviewIpcEvent,
  type WebPreviewIpcListener,
  type WebPreviewIpcMain,
  type WebPreviewRequestDetails,
  type WebPreviewSession,
  type WebPreviewTerminalTarget,
  type WebPreviewView,
  type WebPreviewWindow,
} from "../../../electron/web-preview.ts";
import {
  formatPreviewSelectionDraft,
  isAllowedPreviewUrl,
  MAX_PREVIEW_ERRORS,
  MAX_PREVIEW_ERROR_BYTES,
  MAX_PREVIEW_SELECTOR_CHARS,
  MAX_PREVIEW_TEXT_CHARS,
  normalizePreviewUrl,
  PREVIEW_SELECTION_FOOTER,
  PREVIEW_SELECTION_HEADER,
  PreviewSuspensionCoordinator,
  scalePreviewBounds,
  truncateUtf8Bytes,
} from "../../../shared/web-preview.ts";
import type { WebPreviewPickedElement, WebPreviewState } from "../../../shared/types.ts";

class FakeWebContents {
  readonly id: number;
  readonly handlers = new Map<string, Set<(...args: unknown[]) => void>>();
  readonly sent: Array<{ channel: string; args: unknown[] }> = [];
  readonly captured: Array<{ x: number; y: number; width: number; height: number } | undefined> = [];
  readonly loaded: string[] = [];
  windowOpenHandler: ((details: { url: string }) => { action: "deny" }) | null = null;
  closed = false;
  reloaded = false;

  constructor(id: number) {
    this.id = id;
  }

  setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void {
    this.windowOpenHandler = handler;
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    const set = this.handlers.get(event) ?? new Set();
    set.add(listener);
    this.handlers.set(event, set);
  }

  removeListener(event: string, listener: (...args: unknown[]) => void): void {
    this.handlers.get(event)?.delete(listener);
  }

  loadURL(url: string): Promise<void> {
    this.loaded.push(url);
    return Promise.resolve();
  }

  reload(): void {
    this.reloaded = true;
  }

  capturePage(rect?: { x: number; y: number; width: number; height: number }): Promise<{ toPNG(): Buffer; getSize(): { width: number; height: number } }> {
    this.captured.push(rect);
    return Promise.resolve({ toPNG: () => Buffer.from("fake-png"), getSize: () => ({ width: 10, height: 10 }) });
  }

  send(channel: string, ...args: unknown[]): void {
    this.sent.push({ channel, args });
  }

  close(): void {
    this.closed = true;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.handlers.get(event) ?? [])]) listener(...args);
  }
}

class FakeView {
  readonly webContents: FakeWebContents;
  visible = false;
  bounds = { x: 0, y: 0, width: 0, height: 0 };

  constructor(id: number) {
    this.webContents = new FakeWebContents(id);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = bounds;
  }
}

class FakeSession {
  permissionRequestHandler:
    | ((webContents: unknown, permission: string, callback: (granted: boolean) => void) => void)
    | null = null;
  permissionCheckHandler: ((webContents: unknown, permission: string) => boolean) | null = null;
  completedListener: ((details: WebPreviewRequestDetails) => void) | null = null;
  completedFilter: { urls: string[] } | null = null;
  requestHandlerInstalls = 0;
  readonly webRequest: WebPreviewSession["webRequest"];

  constructor() {
    this.webRequest = {
      onCompleted: (filter, listener) => {
        this.completedFilter = filter;
        this.completedListener = listener;
      },
    };
  }

  setPermissionRequestHandler(
    handler: ((webContents: unknown, permission: string, callback: (granted: boolean) => void) => void) | null,
  ): void {
    this.requestHandlerInstalls += 1;
    this.permissionRequestHandler = handler;
  }

  setPermissionCheckHandler(handler: ((webContents: unknown, permission: string) => boolean) | null): void {
    this.permissionCheckHandler = handler;
  }
}

class FakeIpcMain implements WebPreviewIpcMain {
  readonly listeners = new Map<string, Set<WebPreviewIpcListener>>();

  on(channel: string, listener: WebPreviewIpcListener): void {
    const set = this.listeners.get(channel) ?? new Set();
    set.add(listener);
    this.listeners.set(channel, set);
  }

  removeListener(channel: string, listener: WebPreviewIpcListener): void {
    this.listeners.get(channel)?.delete(listener);
  }

  emit(channel: string, event: WebPreviewIpcEvent, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(channel) ?? [])]) listener(event, ...args);
  }
}

interface FakeWindow extends WebPreviewWindow {
  readonly added: WebPreviewView[];
  readonly removed: WebPreviewView[];
  zoom: number;
}

function makeWindow(): FakeWindow {
  const added: WebPreviewView[] = [];
  const removed: WebPreviewView[] = [];
  const win: FakeWindow = {
    added,
    removed,
    zoom: 1,
    contentView: {
      addChildView: (view) => added.push(view),
      removeChildView: (view) => removed.push(view),
    },
    webContents: { getZoomFactor: () => win.zoom },
  };
  return win;
}

interface Harness {
  manager: WebPreviewManager;
  window: FakeWindow;
  ipc: FakeIpcMain;
  sessions: Map<string, FakeSession>;
  views: FakeView[];
  viewOptions: Array<{ preload: string; session: WebPreviewSession }>;
  states: WebPreviewState[];
  picked: WebPreviewPickedElement[];
  attached: Array<{ terminalId: string; png: Buffer; mediaType: string }>;
  written: Array<{ terminalId: string; data: string }>;
  target: { value: WebPreviewTerminalTarget | null };
  tempDir: string;
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness(): Harness {
  const tempDir = mkdtempSync(join(tmpdir(), "termina-web-preview-"));
  tempDirs.push(tempDir);
  const window = makeWindow();
  const ipc = new FakeIpcMain();
  const sessions = new Map<string, FakeSession>();
  const views: FakeView[] = [];
  const viewOptions: Array<{ preload: string; session: WebPreviewSession }> = [];
  const states: WebPreviewState[] = [];
  const picked: WebPreviewPickedElement[] = [];
  const attached: Array<{ terminalId: string; png: Buffer; mediaType: string }> = [];
  const written: Array<{ terminalId: string; data: string }> = [];
  const target: { value: WebPreviewTerminalTarget | null } = { value: null };
  let webContentsSeq = 0;
  let previewSeq = 0;
  const deps: WebPreviewDeps = {
    sessionForPartition: (partition) => {
      const existing = sessions.get(partition);
      if (existing) return existing;
      const created = new FakeSession();
      sessions.set(partition, created);
      return created;
    },
    createView: (opts) => {
      viewOptions.push(opts);
      const view = new FakeView(++webContentsSeq);
      views.push(view);
      return view;
    },
    ipcMain: ipc,
    emitState: (state) => states.push(state),
    emitPicked: (element) => picked.push(element),
    getTerminalDeliveryTarget: () => target.value,
    attachAgentImage: async (terminalId, png, mediaType) => {
      attached.push({ terminalId, png, mediaType });
      return { ok: true };
    },
    writeTerminal: (terminalId, data) => {
      written.push({ terminalId, data });
      return { ok: true };
    },
    tempDir: () => tempDir,
    randomId: () => `preview-${++previewSeq}`,
  };
  const manager = new WebPreviewManager({ window, preloadPath: "/app/web-preview-preload.cjs", deps });
  return { manager, window, ipc, sessions, views, viewOptions, states, picked, attached, written, target, tempDir };
}

async function openPreview(h: Harness, url = "http://localhost:3000"): Promise<{ id: string; view: FakeView }> {
  const result = await h.manager.open("proj-1", url);
  if (!result.ok) throw new Error(result.error);
  const view = h.views[h.views.length - 1]!;
  return { id: result.previewId, view };
}

/** Stage a selection through the real inspector IPC path. */
async function pickElement(
  h: Harness,
  id: string,
  view: FakeView,
  rect = { x: 5, y: 10, width: 120, height: 80 },
): Promise<void> {
  h.manager.setBounds(id, { x: 0, y: 0, width: 400, height: 300, visible: true });
  expect(h.manager.setInspect(id, true)).toEqual({ ok: true });
  const before = h.picked.length;
  h.ipc.emit(
    "preview-view:picked",
    { sender: { id: view.webContents.id } },
    { selector: "#hero", tag: "div", text: "Hello", rect },
  );
  await vi.waitFor(() => expect(h.picked.length).toBe(before + 1));
}

describe("normalizePreviewUrl", () => {
  it("accepts localhost, loopback, IPv6, wildcard, and *.localhost", () => {
    for (const raw of [
      "localhost:3000",
      "http://127.0.0.1:5175/a?b=1",
      "http://[::1]:8080",
      "http://app.localhost:4000",
      "0.0.0.0:3000",
      "https://localhost:8443/secure",
    ]) {
      expect(isAllowedPreviewUrl(raw), raw).toBe(true);
    }
    expect(normalizePreviewUrl("0.0.0.0:3000")).toMatchObject({ ok: true, url: "http://localhost:3000/" });
    expect(normalizePreviewUrl("localhost:3000")).toMatchObject({ ok: true, url: "http://localhost:3000/" });
  });

  it("rejects external hosts, non-http schemes, credentials, and control characters", () => {
    for (const raw of [
      "https://example.com",
      "file:///etc/passwd",
      "termina-media:foo",
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "http://user:pass@localhost:3000",
      "http://localhost.evil.com",
      "http://evil.com.localhost.evil.com",
      "http://localhost:3000/\u0001",
      "",
    ]) {
      expect(isAllowedPreviewUrl(raw), JSON.stringify(raw)).toBe(false);
    }
  });

  it("carries a compact display URL", () => {
    expect(normalizePreviewUrl("localhost:3000")).toMatchObject({ displayUrl: "http://localhost:3000" });
    expect(normalizePreviewUrl("localhost:3000/page?q=1#h")).toMatchObject({
      displayUrl: "http://localhost:3000/page?q=1#h",
    });
  });
});

describe("preview text helpers", () => {
  it("caps UTF-8 bytes without splitting a code point", () => {
    expect(truncateUtf8Bytes("abc", 10)).toBe("abc");
    expect(truncateUtf8Bytes("aé😀", 3)).toBe("aé");
    expect(truncateUtf8Bytes("😀😀", 4)).toBe("😀");
    expect(truncateUtf8Bytes("abc", 0)).toBe("");
  });

  it("formats one bounded error line without headers or page HTML", () => {
    const line = formatPreviewSelectionDraft({
      selector: "#a",
      tag: "div",
      text: "",
      rect: { x: 0, y: 0, width: 1, height: 1 },
      url: "http://localhost:3000/",
      errors: ["[network] HTTP 404 http://localhost:3000/missing?q=1"],
    });
    expect(line).toContain("[network] HTTP 404");
    expect(line).not.toContain("cookie");
  });
});

describe("formatPreviewSelectionDraft", () => {
  it("frames untrusted data, strips control sequences, and caps every field", () => {
    const draft = formatPreviewSelectionDraft({
      selector: `\u001b[31m#main\u001b[0m${"x".repeat(400)}`,
      tag: "DIV",
      text: `\u001b]0;title\u0007Hello\u0000 world${"y".repeat(400)}`,
      rect: { x: 10.4, y: -2.6, width: 120.2, height: 0.4 },
      url: "http://localhost:3000/page?token=1#secret",
      note: "/compact\u001b[2J please",
      imagePath: "/tmp/shot.png",
      errors: Array.from({ length: 12 }, (_, index) => `err-${index} ${"z".repeat(600)}`),
    });

    expect(draft.startsWith(PREVIEW_SELECTION_HEADER)).toBe(true);
    expect(draft.endsWith(PREVIEW_SELECTION_FOOTER)).toBe(true);
    expect(draft.startsWith("/")).toBe(false);
    expect(draft.startsWith("!")).toBe(false);
    for (const line of draft.split("\n")) {
      expect(line).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
    }

    const lines = draft.split("\n");
    const selector = lines.find((line) => line.startsWith("selector: "))!.slice("selector: ".length);
    expect(selector.length).toBeLessThanOrEqual(MAX_PREVIEW_SELECTOR_CHARS);
    expect(selector.startsWith("#main")).toBe(true);
    const text = lines.find((line) => line.startsWith("text: "))!.slice("text: ".length);
    expect(text.length).toBeLessThanOrEqual(MAX_PREVIEW_TEXT_CHARS);
    expect(text).toContain("Hello world");

    expect(draft).toContain("bounds: 120x0 at 10, -3");
    expect(draft).toContain("http://localhost:3000/page?token=1");
    expect(draft).not.toContain("#secret");
    expect(draft).toContain("note: /compact please");
    expect(draft).toContain("image: /tmp/shot.png");

    const errors = lines.filter((line) => line.startsWith("- "));
    expect(errors).toHaveLength(MAX_PREVIEW_ERRORS);
    expect(errors[0]).toContain("err-2");
    for (const error of errors) {
      expect(Buffer.byteLength(error.slice(2), "utf8")).toBeLessThanOrEqual(MAX_PREVIEW_ERROR_BYTES);
    }
  });
});

describe("scalePreviewBounds", () => {
  it("scales by zoom and clamps to non-negative integers", () => {
    expect(scalePreviewBounds({ x: 5, y: 6, width: 100, height: 50, visible: true }, 2)).toEqual({
      x: 10,
      y: 12,
      width: 200,
      height: 100,
    });
    expect(scalePreviewBounds({ x: -5, y: -6, width: -1, height: 0, visible: true }, 1.5)).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
    });
    expect(scalePreviewBounds({ x: 1, y: 1, width: 10, height: 10, visible: true }, Number.NaN)).toEqual({
      x: 1,
      y: 1,
      width: 10,
      height: 10,
    });
  });
});

describe("PreviewSuspensionCoordinator", () => {
  it("stacks reasons and only restores when every reason resumed", () => {
    const coordinator = new PreviewSuspensionCoordinator();
    const transitions: boolean[] = [];
    const unsubscribe = coordinator.onChange((suspended) => transitions.push(suspended));
    coordinator.suspend("modal");
    coordinator.suspend("review");
    expect(coordinator.isSuspended).toBe(true);
    expect(coordinator.reasons.has("modal")).toBe(true);
    coordinator.resume("modal");
    expect(coordinator.isSuspended).toBe(true);
    coordinator.resume("modal");
    expect(coordinator.isSuspended).toBe(true);
    coordinator.resume("review");
    expect(coordinator.isSuspended).toBe(false);
    expect(transitions).toEqual([true, false]);
    unsubscribe();
    coordinator.suspend("modal");
    expect(transitions).toEqual([true, false]);
  });
});

describe("WebPreviewManager", () => {
  it("creates views in an isolated partition that denies every permission", async () => {
    const h = harness();
    const first = await openPreview(h);
    const session = h.sessions.get("termina-preview:proj-1")!;
    expect(session).toBeDefined();
    expect(h.viewOptions[0]).toMatchObject({ preload: "/app/web-preview-preload.cjs", session });
    expect(first.view.visible).toBe(false);
    expect(first.view.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });

    const grant = vi.fn();
    session.permissionRequestHandler!(null, "media", grant);
    expect(grant).toHaveBeenCalledWith(false);
    expect(session.permissionCheckHandler!(null, "media")).toBe(false);
    expect(session.completedFilter).toEqual({ urls: ["http://*/*", "https://*/*"] });

    await openPreview(h);
    expect(session.requestHandlerInstalls).toBe(1);
  });

  it("blocks foreign navigation and denies window.open", async () => {
    const h = harness();
    const { view } = await openPreview(h);
    const wc = view.webContents;
    expect(wc.windowOpenHandler!({ url: "https://example.com" })).toEqual({ action: "deny" });

    const blocked = { preventDefault: vi.fn(), url: "https://example.com" };
    wc.emit("will-navigate", blocked, "https://example.com");
    expect(blocked.preventDefault).toHaveBeenCalledTimes(1);

    const allowed = { preventDefault: vi.fn(), url: "http://localhost:3000/page" };
    wc.emit("will-navigate", allowed, "http://localhost:3000/page");
    expect(allowed.preventDefault).not.toHaveBeenCalled();

    const redirect = { preventDefault: vi.fn(), url: "file:///etc/passwd" };
    wc.emit("will-redirect", redirect);
    expect(redirect.preventDefault).toHaveBeenCalledTimes(1);

    const frame = { preventDefault: vi.fn(), url: "termina-media:foo" };
    wc.emit("will-frame-navigate", frame);
    expect(frame.preventDefault).toHaveBeenCalledTimes(1);
  });

  it("keeps at most one preview view visible and scales by zoom", async () => {
    const h = harness();
    h.window.zoom = 2;
    const a = await openPreview(h);
    const b = await openPreview(h);
    h.manager.setBounds(a.id, { x: 5, y: 6, width: 100, height: 50, visible: true });
    expect(a.view.visible).toBe(true);
    expect(a.view.bounds).toEqual({ x: 10, y: 12, width: 200, height: 100 });
    h.manager.setBounds(b.id, { x: 3, y: 4, width: 30, height: 20, visible: true });
    expect(a.view.visible).toBe(false);
    expect(b.view.visible).toBe(true);
    expect(b.view.bounds).toEqual({ x: 6, y: 8, width: 60, height: 40 });
    h.manager.setBounds(b.id, { x: 0, y: 0, width: 0, height: 0, visible: true });
    expect(b.view.visible).toBe(false);
    h.manager.setBounds(a.id, { x: 0, y: 0, width: 10, height: 10, visible: false });
    expect(a.view.visible).toBe(false);
  });

  it("accepts picks only from the inspecting preview's webContents and crops the capture", async () => {
    const h = harness();
    const { id, view } = await openPreview(h);
    const wc = view.webContents;
    const payload = { selector: "#hero", tag: "div", text: "Hi", rect: { x: 5, y: 10, width: 120, height: 80 } };

    h.ipc.emit("preview-view:picked", { sender: { id: wc.id + 1 } }, payload);
    h.ipc.emit("preview-view:picked", { sender: { id: wc.id } }, payload);
    expect(wc.captured).toHaveLength(0);
    expect(h.picked).toHaveLength(0);

    await pickElement(h, id, view);
    expect(wc.captured).toEqual([{ x: 5, y: 10, width: 120, height: 80 }]);
    expect(h.picked[0]).toMatchObject({
      previewId: id,
      selector: "#hero",
      tag: "div",
      hasScreenshot: true,
      url: "http://localhost:3000/",
    });
    expect(h.states.at(-1)).toMatchObject({ canSend: true, inspecting: false });
  });

  it("clamps the crop to the view and falls back to a full capture for an empty rect", async () => {
    const h = harness();
    const first = await openPreview(h);
    await pickElement(h, first.id, first.view, { x: -20, y: -10, width: 1000, height: 1000 });
    expect(first.view.webContents.captured[0]).toEqual({ x: 0, y: 0, width: 400, height: 300 });

    const second = await openPreview(h);
    await pickElement(h, second.id, second.view, { x: 20, y: 20, width: 0, height: 0 });
    expect(second.view.webContents.captured[0]).toBeUndefined();
  });

  it("cancels inspect on Escape without staging a pick", async () => {
    const h = harness();
    const { id, view } = await openPreview(h);
    h.manager.setInspect(id, true);
    h.ipc.emit("preview-view:cancel-inspect", { sender: { id: view.webContents.id } });
    expect(h.states.at(-1)).toMatchObject({ inspecting: false });
    h.ipc.emit(
      "preview-view:picked",
      { sender: { id: view.webContents.id } },
      { selector: "#a", tag: "div", text: "", rect: { x: 0, y: 0, width: 1, height: 1 } },
    );
    await Promise.resolve();
    expect(h.picked).toHaveLength(0);
  });

  it("records only >= 400 network responses, capped, with path and query", async () => {
    const h = harness();
    const { id, view } = await openPreview(h);
    const session = h.sessions.get("termina-preview:proj-1")!;
    session.completedListener!({
      url: "http://localhost:3000/api/items?page=2#frag",
      statusCode: 200,
      webContentsId: view.webContents.id,
    });
    expect(h.states.at(-1)?.errorCount).toBe(0);
    session.completedListener!({
      url: "http://localhost:3000/api/items?page=2#frag",
      statusCode: 404,
      webContentsId: view.webContents.id,
    });
    expect(h.states.at(-1)?.errorCount).toBe(1);

    await pickElement(h, id, view);
    h.target.value = {
      kind: "agent",
      busy: false,
      blocked: false,
      sessionFile: "/tmp/session.jsonl",
      pendingImageCount: 0,
    };
    expect((await h.manager.sendSelection(id, "term-1")).ok).toBe(true);
    const draft = h.written[0]!.data;
    expect(draft).toContain("[network] Request failed (HTTP 404)");
    expect(draft).toContain("http://localhost:3000/api/items?page=2");
    expect(draft).not.toContain("#frag");

    for (let index = 0; index < 12; index += 1) {
      session.completedListener!({
        url: `http://localhost:3000/e${index}`,
        statusCode: 500,
        webContentsId: view.webContents.id,
      });
    }
    expect(h.states.at(-1)?.errorCount).toBe(MAX_PREVIEW_ERRORS);
    expect((await h.manager.sendSelection(id, "term-1")).ok).toBe(true);
    expect(h.written[1]!.data.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(
      MAX_PREVIEW_ERRORS,
    );
  });

  it("records console errors only", async () => {
    const h = harness();
    const { view } = await openPreview(h);
    const wc = view.webContents;
    wc.emit("console-message", { level: "warning", message: "warn", sourceId: "http://localhost:3000/a.js" }, 2, "warn", 1, "http://localhost:3000/a.js");
    expect(h.states.at(-1)?.errorCount).toBe(0);
    wc.emit("console-message", { level: "error", message: "boom", sourceId: "http://localhost:3000/a.js" }, 3, "boom", 2, "http://localhost:3000/a.js");
    expect(h.states.at(-1)?.errorCount).toBe(1);
  });

  it("caps open previews per manager", async () => {
    const h = harness();
    for (let index = 0; index < MAX_OPEN_PREVIEWS; index += 1) await openPreview(h);
    const overflow = await h.manager.open("proj-1", "http://localhost:3000");
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.error).toContain(String(MAX_OPEN_PREVIEWS));
  });

  describe("sendSelection", () => {
    it("gates agent delivery on busy, blocked, persistence, and image capacity", async () => {
      const h = harness();
      const { id, view } = await openPreview(h);
      await pickElement(h, id, view);
      const blockedTargets: WebPreviewTerminalTarget[] = [
        { kind: "agent", busy: true, blocked: false, sessionFile: "/tmp/s.jsonl", pendingImageCount: 0 },
        { kind: "agent", busy: false, blocked: true, sessionFile: "/tmp/s.jsonl", pendingImageCount: 0 },
        { kind: "agent", busy: false, blocked: false, sessionFile: null, pendingImageCount: 0 },
        { kind: "agent", busy: false, blocked: false, sessionFile: "/tmp/s.jsonl", pendingImageCount: MAX_PENDING_IMAGES },
      ];
      for (const target of blockedTargets) {
        h.target.value = target;
        const result = await h.manager.sendSelection(id, "term-1");
        expect(result.ok).toBe(false);
        expect(result.attachedImage).toBe(false);
        expect(result.error?.length).toBeGreaterThan(0);
      }
      expect(h.attached).toHaveLength(0);
      expect(h.written).toHaveLength(0);
    });

    it("attaches the PNG and pastes the tagged draft into a ready agent terminal", async () => {
      const h = harness();
      const { id, view } = await openPreview(h);
      await pickElement(h, id, view);
      h.target.value = {
        kind: "agent",
        busy: false,
        blocked: false,
        sessionFile: "/tmp/s.jsonl",
        pendingImageCount: 3,
      };
      const result = await h.manager.sendSelection(id, "term-1", "make it blue");
      expect(result).toEqual({ ok: true, attachedImage: true });
      expect(h.attached).toHaveLength(1);
      expect(h.attached[0]!.mediaType).toBe("image/png");
      const data = h.written[0]!.data;
      expect(data.startsWith("\x1b[200~[Web Preview selection")).toBe(true);
      expect(data.endsWith("\x1b[201~\x1b[201~")).toBe(true);
      expect(data).not.toContain("\r");
      expect(data).toContain("note: make it blue");
    });

    it("writes a private temp PNG for an external CLI and prunes it on dispose", async () => {
      const h = harness();
      const { id, view } = await openPreview(h);
      await pickElement(h, id, view);
      h.target.value = {
        kind: "external-cli",
        busy: false,
        blocked: false,
        sessionFile: null,
        pendingImageCount: 0,
      };
      const result = await h.manager.sendSelection(id, "term-2");
      expect(result).toEqual({ ok: true, attachedImage: false });
      const data = h.written[0]!.data;
      expect(data.startsWith("\x1b[200~")).toBe(true);
      expect(data.endsWith("\x1b[201~")).toBe(true);
      expect(data).not.toContain("\r");
      const imagePath = /image: (\S+)/.exec(data)![1]!;
      expect(imagePath.startsWith(h.tempDir)).toBe(true);
      expect(statSync(imagePath).mode & 0o777).toBe(0o600);
      expect(readFileSync(imagePath)).toEqual(Buffer.from("fake-png"));
      await h.manager.dispose();
      expect(() => statSync(imagePath)).toThrow();
      expect(h.ipc.listeners.get("preview-view:picked")?.size ?? 0).toBe(0);
      expect(h.window.removed).toHaveLength(1);
      expect(view.webContents.closed).toBe(true);
    });

    it("rejects a plain shell terminal", async () => {
      const h = harness();
      const { id, view } = await openPreview(h);
      await pickElement(h, id, view);
      h.target.value = { kind: "shell", busy: false, blocked: false, sessionFile: null, pendingImageCount: 0 };
      const result = await h.manager.sendSelection(id, "term-3");
      expect(result).toEqual({
        ok: false,
        attachedImage: false,
        error: "Select an active agent terminal to send visual context",
      });
    });

    it("requires a staged selection", async () => {
      const h = harness();
      const { id } = await openPreview(h);
      const result = await h.manager.sendSelection(id, "term-1");
      expect(result.ok).toBe(false);
      expect(result.error).toContain("Pick an element");
    });
  });

  it("closes one project's previews without touching another project", async () => {
    const h = harness();
    const first = await openPreview(h);
    const second = await h.manager.open("proj-2", "http://localhost:3001");
    if (!second.ok) throw new Error(second.error);
    h.manager.closeProject("proj-1");
    expect(first.view.webContents.closed).toBe(true);
    expect(h.window.removed).toHaveLength(1);
    const third = h.views.find((view) => view.webContents.id !== first.view.webContents.id)!;
    expect(third.webContents.closed).toBe(false);
  });
});
