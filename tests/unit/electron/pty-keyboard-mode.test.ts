import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PtyKeyboardModeTracker } from "../../../electron/pty-keyboard-mode.ts";
import {
  BRACKETED_PASTE_DISABLE_CSI,
  BRACKETED_PASTE_ENABLE_CSI,
} from "../../../shared/terminal-control.ts";

describe("pty keyboard mode", () => {
  it("stays on legacy keys until the child enables modifier reporting", () => {
    const mode = new PtyKeyboardModeTracker();
    expect(mode.modifierReporting).toBe(false);
    mode.feed("\x1b[?1h");
    expect(mode.applicationCursor).toBe(true);
    expect(mode.modifierReporting).toBe(false);
    mode.feed("\x1b[?1l");
    expect(mode.applicationCursor).toBe(false);
  });

  it("tracks modifyOtherKeys and the kitty keyboard protocol", () => {
    const mode = new PtyKeyboardModeTracker();
    mode.feed("ready\x1b[>4;1m");
    expect(mode.modifierReporting).toBe(true);
    mode.feed("\x1b[>4;0m");
    expect(mode.modifierReporting).toBe(false);
    mode.feed("\x1b[>1u");
    expect(mode.modifierReporting).toBe(true);
    mode.feed("\x1b[<u");
    expect(mode.modifierReporting).toBe(false);
    mode.feed("\x1b[=1u");
    expect(mode.modifierReporting).toBe(true);
    mode.feed("\x1b[=0u");
    expect(mode.modifierReporting).toBe(false);
  });

  it("accepts a mode sequence split across chunks", () => {
    const mode = new PtyKeyboardModeTracker();
    mode.feed("\x1b[>4;");
    expect(mode.modifierReporting).toBe(false);
    mode.feed("2m");
    expect(mode.modifierReporting).toBe(true);
  });

  it("pushes the tracked mode to the renderer that encodes keys", () => {
    const instance = readFileSync(new URL("../../../electron/terminal-instance.ts", import.meta.url), "utf8");
    const runtime = readFileSync(new URL("../../../electron/terminal-runtime.ts", import.meta.url), "utf8");
    const main = readFileSync(new URL("../../../electron/main.ts", import.meta.url), "utf8");
    const renderer = readFileSync(new URL("../../../src/main.ts", import.meta.url), "utf8");
    expect(instance).toContain("this.keyboardMode.feed(data)");
    expect(runtime).toContain("this.host.onPtyKeyboardMode?.(id, terminalGeneration)");
    expect(main).toContain("modifierReporting: inst.modifierReporting");
    expect(main).toContain("applicationCursor: inst.applicationCursor");
    expect(renderer).toContain("pane.view.setKeyboardMode({ modifierReporting, applicationCursor })");
  });
});

describe("bracketed paste mode tracking (refs #278)", () => {
  it("defaults to off", () => {
    expect(new PtyKeyboardModeTracker().bracketedPaste).toBe(false);
  });

  it("enables and disables on DECSET/DECRST 2004", () => {
    const tracker = new PtyKeyboardModeTracker();
    tracker.feed(BRACKETED_PASTE_ENABLE_CSI);
    expect(tracker.bracketedPaste).toBe(true);
    tracker.feed(BRACKETED_PASTE_DISABLE_CSI);
    expect(tracker.bracketedPaste).toBe(false);
  });

  it("sees 2004 among combined private-mode parameters", () => {
    const tracker = new PtyKeyboardModeTracker();
    tracker.feed("\x1b[?1;2004;7h");
    expect(tracker.bracketedPaste).toBe(true);
    expect(tracker.applicationCursor).toBe(true);
    tracker.feed("\x1b[?2004;1l");
    expect(tracker.bracketedPaste).toBe(false);
    expect(tracker.applicationCursor).toBe(false);
  });

  it("survives the core TUI bootstrap CSI run", () => {
    const tracker = new PtyKeyboardModeTracker();
    tracker.feed("\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?7l");
    expect(tracker.bracketedPaste).toBe(true);
    tracker.feed("\x1b[?2026l\x1b[?7h\x1b[?2004l\x1b[?25h\x1b[?1049l");
    expect(tracker.bracketedPaste).toBe(false);
  });

  it("reassembles 2004 split across PTY quanta", () => {
    const tracker = new PtyKeyboardModeTracker();
    tracker.feed("hello\x1b[?20");
    expect(tracker.bracketedPaste).toBe(false);
    tracker.feed("04hworld");
    expect(tracker.bracketedPaste).toBe(true);
  });

  it("holds a trailing ESC and completes on the next chunk", () => {
    const tracker = new PtyKeyboardModeTracker();
    tracker.feed("\x1b");
    tracker.feed("[?2004h");
    expect(tracker.bracketedPaste).toBe(true);
  });

  it("ignores neighboring mode numbers", () => {
    const tracker = new PtyKeyboardModeTracker();
    tracker.feed("\x1b[?200h\x1b[?12004h\x1b[?20040h\x1b[2004h");
    expect(tracker.bracketedPaste).toBe(false);
  });

  it("keeps the last 2004 decision when a later CSI does not mention it", () => {
    const tracker = new PtyKeyboardModeTracker();
    tracker.feed(BRACKETED_PASTE_ENABLE_CSI);
    tracker.feed("\x1b[?25loutput\x1b[H");
    expect(tracker.bracketedPaste).toBe(true);
  });
});

describe("bracketed-paste attach handshake (refs #278)", () => {
  const main = readFileSync(new URL("../../../electron/main.ts", import.meta.url), "utf8");
  const runtime = readFileSync(new URL("../../../electron/terminal-runtime.ts", import.meta.url), "utf8");
  const preload = readFileSync(new URL("../../../electron/preload.ts", import.meta.url), "utf8");
  const renderer = readFileSync(new URL("../../../src/main.ts", import.meta.url), "utf8");
  const ptyView = readFileSync(new URL("../../../src/pty-view.ts", import.meta.url), "utf8");
  const instance = readFileSync(new URL("../../../electron/terminal-instance.ts", import.meta.url), "utf8");

  it("feeds DECSET 2004 only from successfully queued PTY output", () => {
    expect(instance).toContain("notePtyOutput(data: string)");
    expect(instance).toContain("this.keyboardMode.feed(data)");
    const accept = runtime.slice(runtime.indexOf("acceptOutput("), runtime.indexOf("markClosed("));
    expect(accept).toContain("const accepted = this.egress.enqueue(id, terminalGeneration, data)");
    expect(accept).toContain("if (accepted && inst.notePtyOutput(data))");
  });

  it("replays DECSET 2004 on pty:ready before hydrate starts the pump", () => {
    const ready = main.slice(main.indexOf('ipcMain.on("pty:ready"'), main.indexOf('ipcMain.on("pty:ack"'));
    const modesAt = ready.indexOf("this.sendPtyModes(");
    const hydrateAt = ready.indexOf("this.runtime.attach(");
    expect(modesAt).toBeGreaterThan(0);
    expect(hydrateAt).toBeGreaterThan(modesAt);
    expect(main).toContain('"pty:modes"');
    expect(main).toContain("this.sendPtyEvent(");
    expect(main).toContain("bracketedPasteMode: inst.bracketedPasteMode");
    expect(preload).toContain('onPtyModes: (cb) => bindPushEvent("pty:modes", cb)');
    expect(renderer).toContain("window.termina.onPtyModes");
    expect(renderer).toContain("pane.view.setBracketedPasteMode(bracketedPasteMode)");
  });

  it("sends every text paste through term.paste after xterm mode restore", () => {
    expect(ptyView).toContain("setBracketedPasteMode(enabled: boolean)");
    expect(ptyView).toContain("BRACKETED_PASTE_ENABLE_CSI");
    expect(ptyView).toContain("this.term.paste(result.text)");
    expect(ptyView).not.toContain("${text}\\x1b[201~");
    expect(ptyView).not.toContain("this.engine && /[");
    // Image attach still signals the TUI with paste-end; that is not text wrapping.
    expect(ptyView).toContain("this.sendInput(\"\\x1b[201~\")");
  });
});