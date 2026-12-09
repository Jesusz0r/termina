import { describe, expect, it } from "vitest";
import { ApprovalPicker } from "../../../agent-core/main/approval.ts";

function fakeSurface(active = true) {
  let cleared = 0;
  let shown: { prompt: string; rows: number } | null = null;
  return {
    surface: () => ({
      active: () => active,
      setChoices: (prompt: string, rows: Array<{ name: string; hint: string; submit?: string }>) => {
        shown = { prompt, rows: rows.length };
      },
      clearChoices: () => {
        cleared++;
      },
    }),
    stats: () => ({ cleared, shown }),
  };
}

describe("ApprovalPicker programmatic resolution", () => {
  it("logs promptSummary, choices, and resolvableRemotely and resolves by matching requestId", async () => {
    const events: Array<Record<string, unknown>> = [];
    const ui = fakeSurface(true);
    let capturedRequestId = "";
    let triggerRemote: ((cmd: string) => void) | null = null;
    let stopped = false;

    const picker = new ApprovalPicker(
      ui.surface,
      (event) => events.push({ ...event }),
      (requestId, onAnswer) => {
        capturedRequestId = requestId;
        triggerRemote = onAnswer;
        return () => { stopped = true; };
      },
    );

    const pending = picker.ask("Approve bash?\nrm -rf /tmp/x", [
      { name: "Deny", hint: "reject", submit: "/approve deny" },
      { name: "Approve once", hint: "once", submit: "/approve once" },
      { name: "Ignored hint", hint: "no submit" },
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      t: "intervention_requested",
      requestId: capturedRequestId,
      kind: "permission",
      promptSummary: "Approve bash? rm -rf /tmp/x",
      resolvableRemotely: true,
      choices: [
        { id: "0", label: "Deny", command: "/approve deny" },
        { id: "1", label: "Approve once", command: "/approve once" },
      ],
    });

    // Wrong requestId or unoffered command must fail closed.
    expect(picker.answerRemote("wrong-id", "/approve once")).toBe(false);
    expect(picker.answerRemote(capturedRequestId, "/approve always")).toBe(false);
    expect(picker.pending).toBe(true);

    triggerRemote!("/approve once");
    expect(await pending).toBe("/approve once");
    expect(stopped).toBe(true);
    expect(ui.stats().cleared).toBe(1);
    expect(events[1]).toEqual({ t: "intervention_resolved", requestId: capturedRequestId });

    // Stale remote resolution after settlement is ignored.
    expect(picker.answerRemote(capturedRequestId, "/approve deny")).toBe(false);
  });

  it("omits prompt, choices, and remote flag without a remote watcher and cleans up when TUI answers first", async () => {
    const events: Array<Record<string, unknown>> = [];
    const ui = fakeSurface(true);
    const picker = new ApprovalPicker(ui.surface, (event) => events.push({ ...event }));
    const pending = picker.ask("Allow?", [{ name: "Deny", hint: "no", submit: "/approve deny" }]);
    // No explicit remote opt-in: the sidecar event is minimal, so no prompt
    // or command text leaks and absence of the flag fails closed downstream
    // (`resolvableRemotely !== true` is rejected by Electron's companion gate).
    expect(events[0]).toEqual({
      t: "intervention_requested",
      requestId: expect.any(String),
      kind: "permission",
      since: expect.any(Number),
    });
    expect(picker.answer("/approve deny")).toBe(true);
    expect(await pending).toBe("/approve deny");
  });
});
