import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { observeHookWire } from "../../../electron/external-cli/activity.ts";
import { externalCliResumeArgs, hookSessionId } from "../../../electron/external-cli/session.ts";
import { parseTerminalRoster } from "../../../electron/terminal-roster.ts";

describe("external CLI conversation resume", () => {
  it("reads each verified CLI's own hook field", () => {
    expect(hookSessionId("claude", { hook_event_name: "SessionStart", session_id: "8f2c-41" })).toBe("8f2c-41");
    expect(hookSessionId("codex", { hook_event_name: "SessionStart", session_id: "0199a-b2" })).toBe("0199a-b2");
    expect(hookSessionId("grok", { hookEventName: "SessionStart", sessionId: "g-7" })).toBe("g-7");
    expect(hookSessionId("grok", { session_id: "wrong-field" })).toBeNull();
    expect(hookSessionId("gemini", { hook_event_name: "Stop", conversationId: "016171fe-3403-4f5c-b500-9ea33b3d9226" }))
      .toBe("016171fe-3403-4f5c-b500-9ea33b3d9226");
    expect(hookSessionId("gemini", { session_id: "wrong-field" })).toBeNull();
  });

  it("keeps the conversation id through hook wire normalization, whole or split", () => {
    const body = JSON.stringify({ hook_event_name: "SessionStart", session_id: "0199a-b2", source: "startup" });
    expect(hookSessionId("codex", observeHookWire({ payload: body }))).toBe("0199a-b2");
    const grok = JSON.stringify({ hookEventName: "PreToolUse", sessionId: "g-7", toolName: "bash", toolInput: { x: "y".repeat(10) } });
    expect(hookSessionId("grok", observeHookWire({ head: grok.slice(0, 60), tail: grok.slice(-20) }))).toBe("g-7");
    const agy = JSON.stringify({ hook_event_name: "PreToolUse", conversationId: "0a433f30-bf2e-4c7c-b56f-f6e6516cf005",
      toolCall: { name: "run_command", args: { x: "y".repeat(10) } } });
    expect(hookSessionId("gemini", observeHookWire({ payload: agy }))).toBe("0a433f30-bf2e-4c7c-b56f-f6e6516cf005");
    expect(hookSessionId("gemini", observeHookWire({ head: agy.slice(0, 100), tail: agy.slice(-20) })))
      .toBe("0a433f30-bf2e-4c7c-b56f-f6e6516cf005");
  });

  it("does not guess for CLIs without a verified resume path", () => {
    expect(hookSessionId("muse", { session_id: "x1" })).toBeNull();
    expect(externalCliResumeArgs("muse", "x1")).toEqual([]);
  });

  it("builds each CLI's resume args", () => {
    expect(externalCliResumeArgs("claude", "abc")).toEqual(["--resume", "abc"]);
    expect(externalCliResumeArgs("codex", "abc")).toEqual(["resume", "abc"]);
    expect(externalCliResumeArgs("grok", "abc")).toEqual(["--resume", "abc"]);
    expect(externalCliResumeArgs("gemini", "abc")).toEqual(["--conversation", "abc"]);
    expect(externalCliResumeArgs("codex", undefined)).toEqual([]);
  });

  it("never turns a saved id into a flag or a second argument", () => {
    expect(hookSessionId("claude", { session_id: "--dangerously-skip-permissions" })).toBeNull();
    expect(hookSessionId("claude", { session_id: "abc def" })).toBeNull();
    expect(externalCliResumeArgs("codex", "-c")).toEqual([]);
    expect(parseTerminalRoster({ terminals: [
      { id: "term-1", type: "shell", cli: "codex", cliSession: "0199a-b2" },
      { id: "term-2", type: "shell", cli: "claude", cliSession: "--yolo" },
    ] })).toEqual([
      { id: "term-1", type: "shell", cli: "codex", cliSession: "0199a-b2" },
      { id: "term-2", type: "shell", cli: "claude" },
    ]);
  });
});

const mainSource = readFileSync(new URL("../../../electron/main.ts", import.meta.url), "utf8");
const ingestMethod = mainSource.match(/  private ingestExternalHook\([\s\S]*?\n  \}/)?.[0];
if (!ingestMethod) throw new Error("missing ingestExternalHook");

