import { describe, expect, it } from "vitest";
import { closeConfirmation, closeTaskText, needsCloseConfirmation, type TerminalCloseImpact } from "../../../electron/main/close-confirm.ts";

function impact(overrides: Partial<TerminalCloseImpact> = {}): TerminalCloseImpact {
  return { id: "term-1", generation: 1, projectRoot: "/one", cwd: "/one", type: "agent", working: false, exited: false, runId: null, dispatchTask: null, taskText: null, promptPayloadFile: null, childRunIds: [], verifying: false, verifyPid: null, changedFiles: 0, ...overrides };
}

describe("close consequence presentation", () => {
  it("bounds task text and discloses truncation", () => {
    expect(closeTaskText("  Fix\n the parser  ")).toBe("Fix the parser");
    expect(closeTaskText("a".repeat(300))).toBe("a".repeat(240) + "…");
    expect(closeTaskText(null)).toBeNull();
    const options = closeConfirmation({ kind: "project", root: "/one" }, [impact({ working: true, taskText: "Fix the parser" })])!;
    expect(options.detail).toContain("Task: Fix the parser");
    expect(options.detail).not.toContain("Task description unavailable");
  });

  it("does not ask for a clean idle agent, but shell activity is unknown", () => {
    expect(needsCloseConfirmation(impact())).toBe(false);
    expect(closeConfirmation({ kind: "interrupt", id: "term-1" }, [impact()])).toBeNull();
    const options = closeConfirmation({ kind: "interrupt", id: "term-1" }, [impact({ type: "shell" })])!;
    expect(options.detail).toContain("command activity unknown");
    expect(options.message).toContain("term-1");
    expect(options.defaultId).toBe(1);
    expect(options.cancelId).toBe(1);
    expect(needsCloseConfirmation(impact({ type: "shell", exited: true }))).toBe(false);
  });

  
  });

