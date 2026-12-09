import { describe, expect, it } from "vitest";
import { stepTimelineIndex } from "../../../src/timeline.ts";

describe("timeline keyboard", () => {
  it("clamps arrow movement at both ends of the strip", () => {
    expect(stepTimelineIndex(3, 0, 1)).toBe(1);
    expect(stepTimelineIndex(3, 2, -1)).toBe(1);
    // A timeline reads in order: the ends hold instead of wrapping.
    expect(stepTimelineIndex(3, 0, -1)).toBeNull();
    expect(stepTimelineIndex(3, 2, 1)).toBeNull();
    expect(stepTimelineIndex(1, 0, 1)).toBeNull();
    // An empty strip, or a dot that is no longer in the model.
    expect(stepTimelineIndex(0, 0, 1)).toBeNull();
    expect(stepTimelineIndex(3, -1, 1)).toBeNull();
    expect(stepTimelineIndex(3, 3, -1)).toBeNull();
  });

  
  
  });
