import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  acceptReviewHunkOnInstance,
  revertReviewHunkOnInstance,
  type HunkReviewInstance,
} from "../../../electron/main/change-review.ts";
import { buildHunkSpec } from "../../../shared/review-hunk.ts";
import type { PromotionEntryState } from "../../../electron/worldlines/types.ts";

const BASELINE = "one\ntwo\nthree\nfour\nfive\n";
const DISK = "one\nTWO\nthree\nFOUR\nfive\n";
const FIRST = buildHunkSpec(BASELINE, DISK, {
  originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2,
});
const SECOND = buildHunkSpec(BASELINE, DISK, {
  originalStartLineNumber: 4, originalEndLineNumber: 4, modifiedStartLineNumber: 4, modifiedEndLineNumber: 4,
});

function stateOf(text: string): PromotionEntryState {
  return { type: "file", hash: `hash-${text}`, mode: 0o644 };
}

function fixture(baseline = BASELINE, disk = DISK) {
  const path = "/project/file.ts";
  const inst: HunkReviewInstance = {
    baselines: new Map([[path, baseline]]),
    baselineStates: new Map([[path, "run-start"]]),
    modified: new Map([[path, { path, relPath: "file.ts", status: "modified" }]]),
    reviewStates: new Map([[path, stateOf(disk)]]),
  };
  // Mirrors TerminaApp.setBaseline: an explicit null anchor is retained, an
  // omitted one is dropped.
  const setBaseline = vi.fn((target: string, value: string | null, stateId?: string | null) => {
    inst.baselines.set(target, value);
    if (value === null || stateId === undefined) inst.baselineStates.delete(target);
    else inst.baselineStates.set(target, stateId);
  });
  return { path, inst, setBaseline };
}

describe("per-hunk review state", () => {
  it("keeps a partial accept unanchored so recordModified cannot re-anchor it", () => {
    const { path, inst, setBaseline } = fixture();

    const partial = acceptReviewHunkOnInstance({ inst, path, diskText: DISK, hunk: FIRST, setBaseline });
    expect(partial).toEqual({
      ok: true, baseline: "one\nTWO\nthree\nfour\nfive\n", fullyAccepted: false, modifiedChanged: false,
    });
    expect(setBaseline).toHaveBeenLastCalledWith(path, "one\nTWO\nthree\nfour\nfive\n", null);
    // An explicit null is a live entry: recordModified's has() guard keeps it.
    expect(inst.baselineStates.has(path)).toBe(true);
    expect(inst.baselineStates.get(path)).toBeNull();
    if (!inst.baselineStates.has(path)) inst.baselineStates.set(path, "run-start");
    expect(inst.baselineStates.get(path)).toBeNull();

    const done = acceptReviewHunkOnInstance({ inst, path, diskText: DISK, hunk: SECOND, setBaseline });
    expect(done).toEqual({ ok: true, baseline: DISK, fullyAccepted: true, modifiedChanged: true });
    expect(inst.modified.has(path)).toBe(false);
    expect(inst.reviewStates.has(path)).toBe(false);
  });

  it("reverts the remaining hunk from the stored partial baseline, not the anchor", async () => {
    const { path, inst, setBaseline } = fixture();
    acceptReviewHunkOnInstance({ inst, path, diskText: DISK, hunk: FIRST, setBaseline });
    const partialBaseline = inst.baselines.get(path);
    expect(partialBaseline).toBe("one\nTWO\nthree\nfour\nfive\n");
    expect(inst.baselineStates.get(path)).toBeNull();

    const revertFile = vi.fn(async (
      _root: string, _path: string, _expected: PromotionEntryState, _data: string,
    ): Promise<void> => {});
    const deleteBaseline = vi.fn();
    const res = await revertReviewHunkOnInstance({
      inst, root: "/project", path, diskText: DISK, hunk: SECOND,
      deleteBaseline, revertFile, readEntryState: vi.fn(async () => stateOf(partialBaseline!)),
    });

    expect(res).toEqual({ ok: true, fullyReverted: true, modifiedChanged: true });
    expect(revertFile.mock.calls[0][3]).toBe(partialBaseline);
    expect(deleteBaseline).toHaveBeenCalledWith(path);
    expect(inst.modified.has(path)).toBe(false);
  });

  it("treats a null anchor as unanchored in the full-file revert path", () => {
    // revertReviewFile only reads a blob for a string anchor; null must fall
    // back to the stored (partially accepted) UTF-8 baseline.
    const main = readFileSync(new URL("../../../electron/main.ts", import.meta.url), "utf8");
    expect(main).toContain('if (typeof anchor === "string")');
  });

  it("refreshes reviewStates after a partial revert so the next hunk passes the guard", async () => {
    const { path, inst } = fixture();
    let diskNow = DISK;
    let observed: PromotionEntryState = stateOf(diskNow);
    inst.reviewStates.set(path, observed);
    const revertFile = vi.fn(async (
      _root: string, _path: string, expected: PromotionEntryState, data: string,
    ): Promise<void> => {
      // Same guard revertReviewedFile applies via assertPromotionState.
      expect(expected).toEqual(observed);
      diskNow = data;
      observed = stateOf(diskNow);
    });
    const readEntryState = vi.fn(async () => observed);
    const deleteBaseline = vi.fn();
    const revert = (hunk: typeof FIRST) => revertReviewHunkOnInstance({
      inst, root: "/project", path, diskText: diskNow, hunk, deleteBaseline, revertFile, readEntryState,
    });

    expect(await revert(SECOND)).toEqual({ ok: true, fullyReverted: false, modifiedChanged: false });
    expect(inst.reviewStates.get(path)).toEqual(stateOf("one\nTWO\nthree\nfour\nfive\n"));
    expect(deleteBaseline).not.toHaveBeenCalled();

    expect(await revert(FIRST)).toEqual({ ok: true, fullyReverted: true, modifiedChanged: true });
    expect(deleteBaseline).toHaveBeenCalledWith(path);
    expect(inst.modified.has(path)).toBe(false);
  });

  it("fails closed without a string baseline or a verified review state", async () => {
    for (const value of [undefined, null] as const) {
      const { path, inst, setBaseline } = fixture();
      if (value === undefined) inst.baselines.delete(path);
      else inst.baselines.set(path, null);
      expect(acceptReviewHunkOnInstance({ inst, path, diskText: DISK, hunk: FIRST, setBaseline }))
        .toEqual({ ok: false, error: "no baseline captured for this file" });
      expect(setBaseline).not.toHaveBeenCalled();
    }

    const revertFile = vi.fn(async (): Promise<void> => {});
    const { path, inst } = fixture();
    inst.baselines.delete(path);
    expect(await revertReviewHunkOnInstance({
      inst, root: "/project", path, diskText: DISK, hunk: FIRST,
      deleteBaseline: vi.fn(), revertFile, readEntryState: vi.fn(),
    })).toEqual({ ok: false, error: "no baseline captured for this file" });

    inst.baselines.set(path, BASELINE);
    inst.reviewStates.delete(path);
    expect(await revertReviewHunkOnInstance({
      inst, root: "/project", path, diskText: DISK, hunk: FIRST,
      deleteBaseline: vi.fn(), revertFile, readEntryState: vi.fn(),
    })).toEqual({ ok: false, error: "the last edit could not be verified; review the current file before reverting" });
    expect(revertFile).not.toHaveBeenCalled();
  });
});
