import { describe, expect, it } from "vitest";
import {
  applyHunkReplacement,
  buildHunkSpec,
  computeHunkHash,
  isReviewHunkSpec,
  type ReviewHunkSpec,
} from "../../../shared/review-hunk.ts";

function hunk(
  baseline: string,
  current: string,
  change: Omit<ReviewHunkSpec, "hash">,
): ReviewHunkSpec {
  return buildHunkSpec(baseline, current, change);
}

function revert(baseline: string, current: string, spec: ReviewHunkSpec): string {
  return applyHunkReplacement(baseline, current, spec, "revert");
}

function accept(baseline: string, current: string, spec: ReviewHunkSpec): string {
  return applyHunkReplacement(baseline, current, spec, "accept");
}

describe("computeHunkHash", () => {
  it("is deterministic and frames line boundaries", () => {
    expect(computeHunkHash(["a", "b"], ["c"])).toBe(computeHunkHash(["a", "b"], ["c"]));
    expect(computeHunkHash(["a", "b"], ["c"])).toMatch(/^[0-9a-f]{16}$/);
    expect(computeHunkHash(["ab"], [])).not.toBe(computeHunkHash(["a", "b"], []));
    expect(computeHunkHash(["a"], ["b"])).not.toBe(computeHunkHash(["b"], ["a"]));
  });
});

describe("isReviewHunkSpec", () => {
  const spec = hunk("a\n", "b\n", {
    originalStartLineNumber: 1,
    originalEndLineNumber: 1,
    modifiedStartLineNumber: 1,
    modifiedEndLineNumber: 1,
  });

  it("accepts a built spec", () => {
    expect(isReviewHunkSpec(spec)).toBe(true);
  });

  it("rejects malformed values", () => {
    expect(isReviewHunkSpec(null)).toBe(false);
    expect(isReviewHunkSpec([])).toBe(false);
    expect(isReviewHunkSpec("hunk")).toBe(false);
    expect(isReviewHunkSpec({ ...spec, hash: 42 })).toBe(false);
    expect(isReviewHunkSpec({ ...spec, hash: undefined })).toBe(false);
    expect(isReviewHunkSpec({ ...spec, originalEndLineNumber: -1 })).toBe(false);
    expect(isReviewHunkSpec({ ...spec, modifiedStartLineNumber: 1.5 })).toBe(false);
  });
});

describe("applyHunkReplacement", () => {
  it("reverts and accepts a single replacement hunk", () => {
    const baseline = "a\nb\nc\n";
    const current = "a\nB\nc\n";
    const spec = hunk(baseline, current, {
      originalStartLineNumber: 2,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 2,
      modifiedEndLineNumber: 2,
    });

    expect(revert(baseline, current, spec)).toBe(baseline);
    expect(accept(baseline, current, spec)).toBe(current);
  });

  it("reverts and accepts multiple hunks", () => {
    const baseline = "one\ntwo\nthree\nfour\nfive\n";
    const current = "one\nTWO\nthree\nFOUR\nfive\n";
    const first = hunk(baseline, current, {
      originalStartLineNumber: 2,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 2,
      modifiedEndLineNumber: 2,
    });
    const second = hunk(baseline, current, {
      originalStartLineNumber: 4,
      originalEndLineNumber: 4,
      modifiedStartLineNumber: 4,
      modifiedEndLineNumber: 4,
    });

    let reverted = current;
    reverted = revert(baseline, reverted, first);
    reverted = revert(baseline, reverted, second);
    expect(reverted).toBe(baseline);

    let accepted = baseline;
    accepted = accept(accepted, current, first);
    accepted = accept(accepted, current, second);
    expect(accepted).toBe(current);
  });

  it("reverts and accepts a pure insertion before line 1", () => {
    const baseline = "a\nb\n";
    const current = "x\na\nb\n";
    const spec = hunk(baseline, current, {
      originalStartLineNumber: 0,
      originalEndLineNumber: 0,
      modifiedStartLineNumber: 1,
      modifiedEndLineNumber: 1,
    });

    expect(revert(baseline, current, spec)).toBe(baseline);
    expect(accept(baseline, current, spec)).toBe(current);
  });

  it("reverts and accepts a pure insertion mid-file", () => {
    const baseline = "a\nb\nc\n";
    const current = "a\nb\nx\nc\n";
    const spec = hunk(baseline, current, {
      originalStartLineNumber: 2,
      originalEndLineNumber: 0,
      modifiedStartLineNumber: 3,
      modifiedEndLineNumber: 3,
    });

    expect(revert(baseline, current, spec)).toBe(baseline);
    expect(accept(baseline, current, spec)).toBe(current);
  });

  it("reverts and accepts a pure insertion at EOF", () => {
    const baseline = "a\nb";
    const current = "a\nb\nx";
    const spec = hunk(baseline, current, {
      originalStartLineNumber: 2,
      originalEndLineNumber: 0,
      modifiedStartLineNumber: 3,
      modifiedEndLineNumber: 3,
    });

    expect(revert(baseline, current, spec)).toBe(baseline);
    expect(accept(baseline, current, spec)).toBe(current);
  });

  it("reverts and accepts a pure deletion", () => {
    const baseline = "a\nb\nc\n";
    const current = "a\nc\n";
    const spec = hunk(baseline, current, {
      originalStartLineNumber: 2,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 1,
      modifiedEndLineNumber: 0,
    });

    expect(revert(baseline, current, spec)).toBe(baseline);
    expect(accept(baseline, current, spec)).toBe(current);
  });

  it("reverts and accepts a pure deletion at EOF", () => {
    const baseline = "a\nb";
    const current = "a";
    const spec = hunk(baseline, current, {
      originalStartLineNumber: 2,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 1,
      modifiedEndLineNumber: 0,
    });

    expect(revert(baseline, current, spec)).toBe(baseline);
    expect(accept(baseline, current, spec)).toBe(current);
  });

  it("preserves LF line endings", () => {
    const baseline = "a\nb\nc\n";
    const current = "a\nB\nc\n";
    const spec = hunk(baseline, current, {
      originalStartLineNumber: 2,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 2,
      modifiedEndLineNumber: 2,
    });

    expect(revert(baseline, current, spec)).toBe("a\nb\nc\n");
    expect(accept(baseline, current, spec)).toBe("a\nB\nc\n");
  });

  it("preserves CRLF line endings", () => {
    const baseline = "a\r\nb\r\nc\r\n";
    const current = "a\r\nB\r\nc\r\n";
    const spec = hunk(baseline, current, {
      originalStartLineNumber: 2,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 2,
      modifiedEndLineNumber: 2,
    });

    expect(revert(baseline, current, spec)).toBe("a\r\nb\r\nc\r\n");
    expect(accept(baseline, current, spec)).toBe("a\r\nB\r\nc\r\n");
  });

  it("prefers the rewritten text's EOL, then the source's", () => {
    const baseline = "a\nb\n";
    const current = "a\r\nB\r\n";
    const spec = hunk(baseline, current, {
      originalStartLineNumber: 2,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 2,
      modifiedEndLineNumber: 2,
    });

    expect(revert(baseline, current, spec)).toBe("a\r\nb\r\n");
    expect(accept(baseline, current, spec)).toBe("a\nB\n");
  });

  it("adds and removes the trailing newline", () => {
    const addSpec = hunk("hello", "hello\n", {
      originalStartLineNumber: 1,
      originalEndLineNumber: 1,
      modifiedStartLineNumber: 1,
      modifiedEndLineNumber: 2,
    });
    expect(revert("hello", "hello\n", addSpec)).toBe("hello");
    expect(accept("hello", "hello\n", addSpec)).toBe("hello\n");

    const removeSpec = hunk("hello\n", "hello", {
      originalStartLineNumber: 1,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 1,
      modifiedEndLineNumber: 1,
    });
    expect(revert("hello\n", "hello", removeSpec)).toBe("hello\n");
    expect(accept("hello\n", "hello", removeSpec)).toBe("hello");
  });

  it("transitions between an empty file and text", () => {
    const withNewline = hunk("", "hello\n", {
      originalStartLineNumber: 1,
      originalEndLineNumber: 1,
      modifiedStartLineNumber: 1,
      modifiedEndLineNumber: 2,
    });
    expect(revert("", "hello\n", withNewline)).toBe("");
    expect(accept("", "hello\n", withNewline)).toBe("hello\n");

    const withoutNewline = hunk("", "hello", {
      originalStartLineNumber: 1,
      originalEndLineNumber: 1,
      modifiedStartLineNumber: 1,
      modifiedEndLineNumber: 1,
    });
    expect(revert("", "hello", withoutNewline)).toBe("");
    expect(accept("", "hello", withoutNewline)).toBe("hello");

    const cleared = hunk("hello\n", "", {
      originalStartLineNumber: 1,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 1,
      modifiedEndLineNumber: 1,
    });
    expect(revert("hello\n", "", cleared)).toBe("hello\n");
    expect(accept("hello\n", "", cleared)).toBe("");
  });

  it("fails closed on a stale hash", () => {
    const baseline = "a\nb\nc\n";
    const current = "a\nB\nc\n";
    const spec = hunk(baseline, current, {
      originalStartLineNumber: 2,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 2,
      modifiedEndLineNumber: 2,
    });

    expect(() => revert(baseline, "a\nX\nc\n", spec)).toThrow(/no longer matches/);
    expect(() => accept(baseline, "a\nX\nc\n", spec)).toThrow(/no longer matches/);
  });

  it("fails closed on a tampered hash", () => {
    const baseline = "a\nb\n";
    const current = "a\nB\n";
    const spec = {
      ...hunk(baseline, current, {
        originalStartLineNumber: 2,
        originalEndLineNumber: 2,
        modifiedStartLineNumber: 2,
        modifiedEndLineNumber: 2,
      }),
      hash: "0000000000000000",
    };

    expect(() => revert(baseline, current, spec)).toThrow(Error);
    expect(() => accept(baseline, current, spec)).toThrow(Error);
  });

  it("fails closed on out-of-range line bounds", () => {
    const baseline = "a\nb\n";
    const current = "a\nB\n";
    const spec = hunk(baseline, current, {
      originalStartLineNumber: 2,
      originalEndLineNumber: 2,
      modifiedStartLineNumber: 2,
      modifiedEndLineNumber: 2,
    });

    expect(() => accept("a", current, spec)).toThrow(/Invalid original/);
    expect(() => revert(baseline, "a", spec)).toThrow(/Invalid modified/);

    const pastEof = { ...spec, originalStartLineNumber: 99, originalEndLineNumber: 0 };
    expect(() => accept(baseline, current, pastEof)).toThrow(/Invalid original insertion/);
  });
});
