import { describe, expect, it } from "vitest";
import { ACTIVITY_TABS, activityEmptyVisible, initialActivityTabState, reduceActivityTab, resolveActivityTab, stepActivityTab, visibleActivityTabs } from "../../../src/activity-tabs.ts";

describe("activity tabs", () => {
  it("falls back to timeline for unknown stored values", () => {
    expect(resolveActivityTab("plan")).toBe("plan");
    expect(resolveActivityTab("worldlines")).toBe("worldlines");
    expect(resolveActivityTab(null)).toBe("timeline");
    expect(resolveActivityTab("nope")).toBe("timeline");
    expect(resolveActivityTab(undefined)).toBe("timeline");
  });

  it("manual select switches and persists the tab", () => {
    const s0 = initialActivityTabState("timeline");
    const s1 = reduceActivityTab(s0, { type: "select", tab: "plan" });
    expect(s1.active).toBe("plan");
    // Re-selecting the active tab is a no-op (same state identity).
    expect(reduceActivityTab(s1, { type: "select", tab: "plan" })).toBe(s1);
  });

  it.each(ACTIVITY_TABS)("%s arrivals update content without opening or switching tools", (tab) => {
    const s0 = initialActivityTabState("timeline");
    expect(s0.open).toBe(false);
    const s1 = reduceActivityTab(s0, { type: "content", tab, has: true });
    expect(s1.active).toBe("timeline");
    expect(s1.open).toBe(false);
    expect(s1.content[tab]).toBe(true);
    expect(reduceActivityTab(s1, { type: "content", tab, has: true })).toBe(s1);
  });

  it("selection opens tools and closing retains their content and preferred tab", () => {
    const s0 = reduceActivityTab(initialActivityTabState("timeline"), { type: "select", tab: "plan" });
    expect(s0.open).toBe(true);
    const s1 = reduceActivityTab(s0, { type: "content", tab: "modified", has: true });
    expect(s1.active).toBe("plan");
    expect(s1.open).toBe(true);
    const closed = reduceActivityTab(s1, { type: "close" });
    expect(closed.open).toBe(false);
    expect(closed.active).toBe("plan");
    expect(closed.content.modified).toBe(true);
    expect(reduceActivityTab(closed, { type: "close" })).toBe(closed);
    expect(reduceActivityTab(closed, { type: "select", tab: "plan" }).open).toBe(true);
  });

  it("timeline content never auto-switches", () => {
    const s0 = initialActivityTabState("plan");
    const s1 = reduceActivityTab(s0, { type: "content", tab: "timeline", has: true });
    expect(s1.active).toBe("plan");
  });

  it("content loss never switches away", () => {
    const s0 = reduceActivityTab(initialActivityTabState("plan"), { type: "content", tab: "plan", has: true });
    const s1 = reduceActivityTab(s0, { type: "content", tab: "plan", has: false });
    expect(s1.active).toBe("plan");
    expect(s1.content.plan).toBe(false);
  });

  it("updates badges without switching", () => {
    const s0 = initialActivityTabState("timeline");
    const s1 = reduceActivityTab(s0, { type: "content", tab: "modified", has: true });
    expect(s1.active).toBe("timeline");
    expect(s1.content.modified).toBe(true);
  });

  it("hiding the active tab falls back to timeline", () => {
    const s0 = reduceActivityTab(initialActivityTabState("timeline"), { type: "select", tab: "modified" });
    const s1 = reduceActivityTab(s0, { type: "visibility", tab: "modified", visible: false });
    expect(s1.active).toBe("timeline");
    // Hidden tabs cannot be selected.
    expect(reduceActivityTab(s1, { type: "select", tab: "modified" })).toBe(s1);
  });

  it("arrow navigation walks only the visible tabs and wraps", () => {
    const hidden = reduceActivityTab(initialActivityTabState("timeline"), { type: "visibility", tab: "plan", visible: false });
    expect(visibleActivityTabs(hidden)).toEqual(["checks", "timeline", "worldlines", "modified"]);
    // The hidden tab is skipped in both directions.
    expect(stepActivityTab(visibleActivityTabs(hidden), "timeline", 1)).toBe("worldlines");
    expect(stepActivityTab(visibleActivityTabs(hidden), "worldlines", -1)).toBe("timeline");
    const noWorldlines = reduceActivityTab(initialActivityTabState("timeline"), { type: "visibility", tab: "worldlines", visible: false });
    expect(visibleActivityTabs(noWorldlines)).toEqual(["checks", "timeline", "plan", "modified"]);
    expect(stepActivityTab(visibleActivityTabs(noWorldlines), "plan", 1)).toBe("modified");
    expect(stepActivityTab(visibleActivityTabs(noWorldlines), "modified", -1)).toBe("plan");
    // Wrapping keeps every visible tab reachable by arrows alone.
    expect(stepActivityTab(ACTIVITY_TABS, "modified", 1)).toBe("checks");
    expect(stepActivityTab(ACTIVITY_TABS, "checks", -1)).toBe("modified");
    // Unreachable cases stay put instead of throwing.
    expect(stepActivityTab(["timeline"], "timeline", 1)).toBe("timeline");
    expect(stepActivityTab(ACTIVITY_TABS, "nope" as never, 1)).toBe("nope");
  });

  it("empty copy shows only on the selected tab with no content", () => {
    const s0 = initialActivityTabState("timeline");
    expect(activityEmptyVisible(s0, "timeline")).toBe(false);
    expect(activityEmptyVisible(reduceActivityTab(s0, { type: "select", tab: "timeline" }), "timeline")).toBe(true);
    expect(activityEmptyVisible(s0, "plan")).toBe(false);
    expect(activityEmptyVisible(s0, "worldlines")).toBe(false);
    expect(activityEmptyVisible(s0, "modified")).toBe(false);

    const s1 = reduceActivityTab(s0, { type: "select", tab: "plan" });
    expect(activityEmptyVisible(s1, "timeline")).toBe(false);
    expect(activityEmptyVisible(s1, "plan")).toBe(true);

    const s2 = reduceActivityTab(s1, { type: "content", tab: "plan", has: true });
    expect(activityEmptyVisible(s2, "plan")).toBe(false);

    // Terminal switch: this tab's content is gone, so the copy returns.
    const s3 = reduceActivityTab(s2, { type: "content", tab: "plan", has: false });
    expect(activityEmptyVisible(s3, "plan")).toBe(true);

    // Another tab filling does not hide this tab's copy.
    const s4 = reduceActivityTab(s3, { type: "content", tab: "modified", has: true });
    expect(activityEmptyVisible(s4, "plan")).toBe(true);
    expect(activityEmptyVisible(s4, "modified")).toBe(false);
  });

  
  
  
  
  });
