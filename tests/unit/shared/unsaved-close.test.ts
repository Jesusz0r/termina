import { describe, expect, it } from "vitest";
import { decideUnsavedClose } from "../../../shared/unsaved-close.ts";

describe("decideUnsavedClose", () => {
  it("proceeds when nothing is dirty, ignoring a leftover choice", () => {
    expect(decideUnsavedClose(false, null)).toBe("proceed");
    expect(decideUnsavedClose(false, "cancel")).toBe("proceed");
    expect(decideUnsavedClose(false, "save")).toBe("proceed");
  });

  it("saves, discards, or aborts when buffers are dirty", () => {
    expect(decideUnsavedClose(true, "save")).toBe("save");
    expect(decideUnsavedClose(true, "discard")).toBe("proceed");
    expect(decideUnsavedClose(true, "cancel")).toBe("abort");
    expect(decideUnsavedClose(true, null)).toBe("abort");
  });
});

