import { describe, expect, it } from "vitest";
import {
  AttentionNotifier,
  type AttentionNotification,
  type AttentionNotifierOptions,
  type AttentionPreferences,
  type AttentionSource,
  type AttentionTarget,
} from "../../../electron/attention-notifier.ts";
import type { AgentActivityView, VerifyInfo } from "../../../shared/types.ts";

const SOURCE: AttentionSource = { terminalId: "term-1", projectId: "proj-1", projectName: "demo" };

function preferences(overrides: Partial<AttentionPreferences> = {}): AttentionPreferences {
  return {
    notifyOnBlocked: true,
    notifyOnVerify: true,
    notifyOnTaskDone: false,
    notifyOnlyWhenUnfocused: true,
    ...overrides,
  };
}

function harness(overrides: Partial<AttentionNotifierOptions> = {}) {
  let clock = 1_000_000;
  const shown: AttentionNotification[] = [];
  const opened: AttentionTarget[] = [];
  const prefs = preferences();
  const notifier = new AttentionNotifier({
    show: (notification) => shown.push(notification),
    openTarget: (target) => opened.push(target),
    preferences: () => prefs,
    focused: () => false,
    supported: () => true,
    hidden: () => false,
    now: () => clock,
    ...overrides,
  });
  return { notifier, shown, opened, prefs, advance: (ms: number) => { clock += ms; } };
}

function blocked(reason: AgentActivityView["reason"], requestId?: string): AgentActivityView {
  return {
    state: "blocked",
    reason,
    intervention: requestId ? { requestId, kind: "permission", since: 1 } : null,
  };
}

function working(): AgentActivityView {
  return { state: "working", reason: null, intervention: null };
}

function verify(state: VerifyInfo["state"], summary = "tests"): VerifyInfo {
  return { state, command: "pnpm test", summary };
}

describe("AttentionNotifier blocked transitions", () => {
  it("notifies once on entering blocked and not again while it stays blocked", () => {
    const h = harness();
    h.notifier.noteActivity(SOURCE, blocked("permission-required", "req-1"));
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0]!.title).toBe("Approval needed");

    h.advance(60_000);
    h.notifier.noteActivity(SOURCE, blocked("permission-required", "req-1"));
    expect(h.shown).toHaveLength(1);

    h.notifier.noteActivity(SOURCE, working());
    h.notifier.noteActivity(SOURCE, blocked("stalled"));
    expect(h.shown.map((notification) => notification.title)).toEqual(["Approval needed", "Agent stalled"]);
  });

  it("ignores blocked reasons that are not attention moments", () => {
    const h = harness();
    h.notifier.noteActivity(SOURCE, blocked("sidecar-paused"));
    expect(h.shown).toHaveLength(0);
  });

  it("does not notify again for a repeated requestId after leaving blocked", () => {
    const h = harness();
    h.notifier.noteActivity(SOURCE, blocked("permission-required", "req-1"));
    expect(h.shown).toHaveLength(1);

    h.notifier.noteActivity(SOURCE, working());
    h.advance(60_000);
    h.notifier.noteActivity(SOURCE, blocked("permission-required", "req-1"));
    expect(h.shown).toHaveLength(1);

    h.notifier.noteActivity(SOURCE, working());
    h.notifier.noteActivity(SOURCE, blocked("permission-required", "req-2"));
    expect(h.shown).toHaveLength(2);
  });
});

describe("AttentionNotifier verify verdicts", () => {
  it("notifies for pass, fail and timeout only", () => {
    const h = harness();
    h.notifier.noteVerify(SOURCE, verify("running"));
    h.notifier.noteVerify(SOURCE, verify("untested"));
    h.notifier.noteVerify(SOURCE, verify("cancelled"));
    h.notifier.noteVerify(SOURCE, verify("stale"));
    expect(h.shown).toHaveLength(0);

    h.notifier.noteVerify(SOURCE, verify("pass"));
    h.notifier.noteVerify(SOURCE, verify("fail"));
    h.notifier.noteVerify(SOURCE, verify("timeout"));
    expect(h.shown.map((notification) => notification.title)).toEqual([
      "Verify passed",
      "Verify failed",
      "Verify timed out",
    ]);
  });
});

describe("AttentionNotifier dispatched tasks", () => {
  it("only notifies for completion or failure when the toggle is on", () => {
    const h = harness();
    h.notifier.noteTaskDone(SOURCE, "Fix parser", "completed");
    h.notifier.noteTaskDone(SOURCE, "Fix parser", "failed");
    expect(h.shown).toHaveLength(0);

    h.prefs.notifyOnTaskDone = true;
    h.notifier.noteTaskDone(SOURCE, "Fix parser", "completed");
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0]!.body).toContain("Fix parser");

    h.advance(20_000);
    h.notifier.noteTaskDone(SOURCE, "Fix parser", "failed");
    h.notifier.noteTaskDone(SOURCE, "Fix parser", "incomplete");
    h.notifier.noteTaskDone(SOURCE, "Fix parser", "interrupted");
    expect(h.shown.map((notification) => notification.title)).toEqual(["Plan task finished", "Plan task failed"]);
  });
});

describe("AttentionNotifier suppression", () => {
  it("suppresses while the window is focused unless the preference is off", () => {
    const h = harness({ focused: () => true });
    h.notifier.noteVerify(SOURCE, verify("pass"));
    expect(h.shown).toHaveLength(0);

    h.prefs.notifyOnlyWhenUnfocused = false;
    h.notifier.noteVerify(SOURCE, verify("pass"));
    expect(h.shown).toHaveLength(1);
  });

  it("suppresses in E2E/test runs and when the OS has no notifications", () => {
    const hidden = harness({ hidden: () => true });
    hidden.notifier.noteVerify(SOURCE, verify("fail"));
    expect(hidden.shown).toHaveLength(0);

    const unsupported = harness({ supported: () => false });
    unsupported.notifier.noteVerify(SOURCE, verify("fail"));
    expect(unsupported.shown).toHaveLength(0);
  });

  it("honors the per-category preference", () => {
    const h = harness();
    h.prefs.notifyOnBlocked = false;
    h.prefs.notifyOnVerify = false;
    h.notifier.noteActivity(SOURCE, blocked("lease-wait"));
    h.notifier.noteVerify(SOURCE, verify("fail"));
    expect(h.shown).toHaveLength(0);
  });
});

describe("AttentionNotifier rate limits", () => {
  it("applies a 15s cooldown per terminal and reason", () => {
    const h = harness();
    h.notifier.noteVerify(SOURCE, verify("fail"));
    h.advance(10_000);
    h.notifier.noteVerify(SOURCE, verify("fail"));
    expect(h.shown).toHaveLength(1);

    h.advance(5_001);
    h.notifier.noteVerify(SOURCE, verify("fail"));
    expect(h.shown).toHaveLength(2);

    h.notifier.noteVerify({ ...SOURCE, terminalId: "term-2" }, verify("fail"));
    expect(h.shown).toHaveLength(3);
  });
});

describe("AttentionNotifier click routing", () => {
  it("opens the captured target when the notification is clicked", () => {
    const h = harness();
    h.notifier.noteVerify(SOURCE, verify("timeout"));
    expect(h.shown).toHaveLength(1);

    h.shown[0]!.onClick();
    expect(h.opened).toEqual([h.shown[0]!.target]);
    expect(h.opened[0]).toMatchObject({
      terminalId: "term-1",
      projectId: "proj-1",
      reason: "verify:timeout",
    });
  });
});

describe("AttentionNotifier copy hygiene", () => {
  it("bounds copy and strips control characters", () => {
    const h = harness();
    h.prefs.notifyOnTaskDone = true;
    h.notifier.noteTaskDone(SOURCE, `bad\u0007\n${"x".repeat(400)}`, "completed");
    const body = h.shown[0]!.body;
    expect(body).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(body.length).toBeLessThanOrEqual(200);
  });

  it("stops notifying after dispose", () => {
    const h = harness();
    h.notifier.dispose();
    h.notifier.noteVerify(SOURCE, verify("fail"));
    expect(h.shown).toHaveLength(0);
  });

  it("caps tracked blocked terminals at MAX_TRACKED via oldest eviction", () => {
    const h = harness();
    for (let i = 1; i <= 260; i++) {
      h.notifier.noteActivity({ ...SOURCE, terminalId: `term-${i}` }, blocked("stalled"));
    }
    expect(h.shown).toHaveLength(260);

    // term-1 was evicted (>256 entries), so staying blocked re-notifies after cooldown,
    // while term-260 stays tracked and remains suppressed while still blocked.
    h.advance(20_000);
    h.notifier.noteActivity({ ...SOURCE, terminalId: "term-260" }, blocked("stalled"));
    expect(h.shown).toHaveLength(260);
    h.notifier.noteActivity({ ...SOURCE, terminalId: "term-1" }, blocked("stalled"));
    expect(h.shown).toHaveLength(261);
  });
});
