import type { AgentTerminalInstance } from "../terminal-instance.js";
import type { PromotionEntryState } from "../worldlines/types.js";
import { applyHunkReplacement, type ReviewHunkSpec } from "../../shared/review-hunk.js";

/** Canonical baseline semantics for Change Review. */
export async function reviewBaseline(inst: Pick<AgentTerminalInstance, "baselines" | "baselineFills" | "modified">, path: string, live: () => boolean) {
  if (!inst.baselines.has(path)) {
    const pending = inst.baselineFills.get(path);
    if (pending) await pending;
  }
  if (!live()) return { status: "modified" as const, baseline: undefined };
  const status = inst.modified.get(path)?.status;
  const baseline = inst.baselines.get(path);
  if (baseline === undefined) return { status: status === "deleted" ? "deleted" as const : "modified" as const, baseline: undefined };
  if (baseline === null) return { status: "created" as const, baseline: null };
  return { status: status === "deleted" ? "deleted" as const : "modified" as const, baseline };
}

/** The per-terminal review state a hunk operation reads and updates. */
export type HunkReviewInstance = Pick<
  AgentTerminalInstance,
  "baselines" | "baselineStates" | "modified" | "reviewStates"
>;

/**
 * Fold one current hunk into the baseline. The baseline is rewritten with an
 * explicit null anchor: the pre-run blob no longer matches it, but dropping the
 * entry entirely would let `recordModified` re-anchor it to the run start and
 * lose the partial accept. Accepting the last hunk clears the review entry.
 */
export function acceptReviewHunkOnInstance(opts: {
  inst: HunkReviewInstance;
  path: string;
  diskText: string;
  hunk: ReviewHunkSpec;
  setBaseline: (path: string, value: string | null, stateId?: string | null) => void;
}): { ok: true; baseline: string; fullyAccepted: boolean; modifiedChanged: boolean } | { ok: false; error: string } {
  const currentBaseline = opts.inst.baselines.get(opts.path);
  if (typeof currentBaseline !== "string") return { ok: false, error: "no baseline captured for this file" };
  let nextBaseline: string;
  try {
    nextBaseline = applyHunkReplacement(currentBaseline, opts.diskText, opts.hunk, "accept");
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  opts.setBaseline(opts.path, nextBaseline, null);
  if (nextBaseline === opts.diskText) {
    opts.inst.modified.delete(opts.path);
    opts.inst.reviewStates.delete(opts.path);
    return { ok: true, baseline: nextBaseline, fullyAccepted: true, modifiedChanged: true };
  }
  return { ok: true, baseline: nextBaseline, fullyAccepted: false, modifiedChanged: false };
}

/**
 * Restore one hunk of the current file from the baseline. A partial revert
 * refreshes the observed entry state so the next consecutive hunk still passes
 * the promotion-state guard; reverting the last hunk drops the review entry.
 */
export async function revertReviewHunkOnInstance(opts: {
  inst: HunkReviewInstance;
  root: string;
  path: string;
  diskText: string;
  hunk: ReviewHunkSpec;
  deleteBaseline: (path: string) => void;
  revertFile: (root: string, path: string, expected: PromotionEntryState, data: string) => Promise<void>;
  readEntryState: (path: string) => Promise<PromotionEntryState>;
}): Promise<{ ok: true; fullyReverted: boolean; modifiedChanged: boolean } | { ok: false; error: string }> {
  const baseline = opts.inst.baselines.get(opts.path);
  if (typeof baseline !== "string") return { ok: false, error: "no baseline captured for this file" };
  const reviewed = opts.inst.reviewStates.get(opts.path);
  if (!reviewed) {
    return { ok: false, error: "the last edit could not be verified; review the current file before reverting" };
  }
  let nextDisk: string;
  try {
    nextDisk = applyHunkReplacement(baseline, opts.diskText, opts.hunk, "revert");
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  try {
    await opts.revertFile(opts.root, opts.path, reviewed, nextDisk);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  if (nextDisk === baseline) {
    opts.deleteBaseline(opts.path);
    opts.inst.modified.delete(opts.path);
    return { ok: true, fullyReverted: true, modifiedChanged: true };
  }
  opts.inst.reviewStates.set(opts.path, await opts.readEntryState(opts.path));
  return { ok: true, fullyReverted: false, modifiedChanged: false };
}
