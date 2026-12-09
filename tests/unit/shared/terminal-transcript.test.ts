import { describe, expect, it, vi } from "vitest";
import { terminalOscUri, terminalTranscriptEntryId, terminalTranscriptUri } from "../../../shared/terminal-link.ts";
import { toggleTranscriptEntryControl } from "../../../shared/terminal-control.ts";

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: class {} }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("../../../src/components/modals", () => ({ toast: vi.fn() }));

describe("terminal transcript controls", () => {
  it.each([1, 42, Number.MAX_SAFE_INTEGER])("round-trips entry %s", (entryId) => {
    const uri = terminalTranscriptUri(entryId);
    expect(uri).toBe(`selt-transcript:${entryId}`);
    expect(terminalTranscriptEntryId(uri)).toBe(entryId);
    expect(toggleTranscriptEntryControl(entryId)).toBe(`\x1b[?9002;${entryId}h`);
    expect(terminalOscUri(uri)).toBeNull();
  });

  it.each([0, -0, -1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects invalid numeric id %s", (entryId) => {
    expect(() => terminalTranscriptUri(entryId)).toThrow(RangeError);
    expect(() => toggleTranscriptEntryControl(entryId)).toThrow(RangeError);
  });

  it.each([
    "", "selt-transcript:", "selt-transcript:0", "selt-transcript:01",
    "selt-transcript:-1", "selt-transcript:+1", "selt-transcript:1.0",
    "selt-transcript:1e2", "selt-transcript:0x10", "selt-transcript:NaN",
    "selt-transcript:Infinity", "selt-transcript:9007199254740992",
    "selt-transcript:999999999999999999999999999999999999999999999999",
    "selt-transcript: 1", " selt-transcript:1", "selt-transcript:1 ",
    "selt-transcript:1\n", "selt-transcript:1\r\n", "selt-transcript:1\0",
    "selt-transcript:1\x1b[?9002;2h", "selt-transcript:1;2",
    "selt-transcript:1/path", "selt-transcript:1?entry=2", "selt-transcript:1#2",
    "selt-transcript://1", "selt-transcript:%31", "selt-transcript:１",
    "SELT-TRANSCRIPT:1", "https://example.com/selt-transcript:1",
    "file://selt.local/?target=selt-transcript:1",
  ])("rejects malformed or forged URI %j", (uri) => {
    expect(terminalTranscriptEntryId(uri)).toBeNull();
  });

  it.each([
    "selt-transcript:1", " selt-transcript:1 ", "SELT-TRANSCRIPT:1",
    "selt-transcript:src/app.ts", "selt-transcript://src/app.ts",
  ])("does not promote markdown target %j to an internal link", (target) => {
    expect(terminalOscUri(target)).toBeNull();
  });
});

