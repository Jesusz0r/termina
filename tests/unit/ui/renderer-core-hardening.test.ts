import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EvidenceSummary, WorldlineSummary } from "../../../shared/types";
import { TimelineView } from "../../../src/timeline.ts";
import { installFakeDom, type FakeDocument, type FakeEl } from "./fake-dom.ts";

type Worldlines = typeof import("../../../src/worldlines.ts");

describe("hardening behavior (refs #217)", () => {
  let worldlines: Worldlines;
  let fake: { document: FakeDocument; modalRoot: FakeEl; cleanup: () => void };

  function summary(label: "A" | "B", overrides: Partial<WorldlineSummary> = {}): WorldlineSummary {
    return {
      id: `cmp-1-${label.toLowerCase()}`,
      comparisonId: "cmp-1",
      label,
      role: label === "A" ? "reference" : "alternative",
      comparisonBaseStateId: "base",
      promotionBaseStateId: "base",
      headStateId: "head",
      sourceRunId: "run-1",
      terminalId: null,
      version: 1,
      state: "ready",
      error: null,
      root: `/r/${label.toLowerCase()}`,
      sessionFile: "session.jsonl",
      model: null,
      thinkingLevel: null,
      createdAt: Date.now(),
      ...overrides,
    };
  }

  function makePanel(): FakeEl {
    const panel = fake.document.createElement("div");
    for (const id of ["worldline-list", "worldline-count", "worldline-summary"]) {
      const el = fake.document.createElement("div");
      el.id = id;
      panel.appendChild(el);
    }
    const header = fake.document.createElement("div");
    header.className = "panel-header";
    panel.appendChild(header);
    return panel;
  }

  beforeAll(async () => {
    fake = installFakeDom();
    worldlines = await import("../../../src/worldlines.ts");
  });

  afterAll(() => {
    fake.cleanup();
  });

  it("forgets a candidate terminal badge when it closes without replacement", () => {
    const view = new worldlines.WorldlinesView(makePanel() as unknown as HTMLElement);
    view.bind({});
    view.upsert(summary("A", { terminalId: "term-9", version: 1 }));
    view.upsert(summary("B", { version: 1 }));
    expect(view.labelOfTerminal("term-9")).toBe("A");
    view.upsert(summary("A", { terminalId: null, version: 2 }));
    expect(view.labelOfTerminal("term-9")).toBeNull();
  });

  it("falls back hostile verdict, evidence, and candidate states to valid classes", () => {
    const panel = makePanel();
    const view = new worldlines.WorldlinesView(panel as unknown as HTMLElement);
    view.bind({});
    view.upsert(summary("A", { state: "evil-state" as WorldlineSummary["state"] }));
    view.upsert(summary("B"));
    const evidence: EvidenceSummary = {
      comparisonId: "cmp-1",
      ts: Date.now(),
      byCandidate: {
        A: [{ kind: "verify", stateId: "s", baseStateId: "b", status: "evil\" onload=\"x" as "pass", result: {}, reason: null }],
        B: [],
      },
      profiles: [{ profile: "preserve-api", winner: "evil\" onload=\"x" as "A", reason: "", eligibility: {} }],
      error: null,
    };
    view.upsertEvidence(evidence);
    expect(panel.querySelector(".cand-state")!.className).toBe("cand-state state-unknown");
    expect(panel.querySelector(".cand-state")!.textContent).toBe("unknown");
    expect(panel.querySelector(".verdict")!.className).toBe("verdict verdict-unknown");
    expect(panel.querySelector(".verdict")!.textContent).toBe("unknown");
    expect(panel.querySelector(".evidence-line")!.className).toBe("evidence-line evidence-unknown");
  });

  it("renders an unknown recorder state as unknown, not paused", () => {
    const container = fake.document.createElement("div");
    for (const id of ["timeline-dots", "timeline-count", "timeline-prefix", "timeline-recorder", "btn-timeline-play"]) {
      const el = fake.document.createElement("div");
      el.id = id;
      container.appendChild(el);
    }
    const view = new TimelineView(container as unknown as HTMLElement);
    view.setRecorder("evil-state" as "ready");
    const recorder = container.querySelector("#timeline-recorder")!;
    expect(recorder.className).toBe("timeline-recorder rec-unknown");
    expect(recorder.textContent).toBe("unknown");
  });
});
