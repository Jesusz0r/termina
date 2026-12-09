import { describe, expect, it } from "vitest";
import { formatProjectSnapshot, MAX_PROJECT_SNAPSHOT_BYTES } from "../../../electron/main/project-snapshot.ts";

/**
 * Source-level probes for the per-turn project snapshot: main writes a
 * bounded tree inventory per agent terminal at creation and refreshes it on
 * debounced watcher bursts. The host reads it before diagnostics in the
 * bounded context channel. Formatting is tested behaviorally below; the
 * Electron project-context suite covers publication and refresh.
 */

describe("project snapshot formatting", () => {
  const root = "/projects/example";

  
  it.each([false, true])("returns no context for an empty listing (truncated: %s)", (truncated) => {
    expect(formatProjectSnapshot(root, { entries: [], truncated })).toBeNull();
  });

  
  it("accepts a snapshot at exactly the byte limit without truncation", () => {
    const overhead = formatProjectSnapshot(root, { entries: ["x"], truncated: false })!.byteLength - 1;
    const content = formatProjectSnapshot(root, { entries: ["x".repeat(MAX_PROJECT_SNAPSHOT_BYTES - overhead)], truncated: false })!;
    expect(content.byteLength).toBe(MAX_PROJECT_SNAPSHOT_BYTES);
    expect(content.toString()).not.toContain("\n…(truncated)\n");
  });

  it.each(["x", "界", "🧪"])("retains the largest complete prefix of long paths: %s", (character) => {
    const entries = ["top.txt", ...Array.from({ length: 25 }, (_, index) => `${character.repeat(650)}/file-${index}.txt`)];
    const content = formatProjectSnapshot(root, { entries, truncated: false })!;
    const text = content.toString();
    const retained = text.split("```text\n")[1]!.split("\n…(truncated)\n")[0]!.split("\n");
    expect(retained.length).toBeGreaterThan(1);
    expect(retained).toEqual(entries.slice(0, retained.length));
    expect(content.byteLength).toBeLessThanOrEqual(MAX_PROJECT_SNAPSHOT_BYTES);
    expect(content.byteLength + Buffer.byteLength(entries[retained.length]! + "\n")).toBeGreaterThan(MAX_PROJECT_SNAPSHOT_BYTES);
    expect(text.endsWith("…(truncated)\n```\n")).toBe(true);
    expect(text).not.toContain("\uFFFD");
  });

  it("returns no context when even the first path cannot fit", () => {
    expect(formatProjectSnapshot(root, { entries: ["x".repeat(MAX_PROJECT_SNAPSHOT_BYTES)], truncated: false })).toBeNull();
  });
});
