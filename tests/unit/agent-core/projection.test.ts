import { describe, it, expect, beforeAll } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as session from "../../../agent-core/session.ts";

let projectRequest: any;
let projectPersistedMessages: any;
let RequestOverlays: any;
let buildRequestOverlay: any;
let userPromptContent: any;

function toolUse(id: string, name: string, path: string) {
  return { type: "tool_use", id, name, input: { path } };
}

function toolResult(id: string, content = "ok") {
  return { type: "tool_result", tool_use_id: id, content };
}

function message(role: string, content: any, sseq = 0) {
  return { role, content, sseq, tokens: 0 };
}

function jsonBytes(value: any) {
  return Buffer.from(JSON.stringify(value), "utf8");
}

function serializedNeedle(needle: string) {
  const encoded = JSON.stringify(String(needle));
  return encoded ? encoded.slice(1, -1) : String(needle);
}

function countText(value: any, needle: string) {
  const source = String(value);
  const direct = source.split(String(needle)).length - 1;
  if (direct > 0) return direct;
  return source.split(serializedNeedle(needle)).length - 1;
}

function indexText(value: any, needle: string) {
  const source = String(value);
  const direct = source.indexOf(String(needle));
  return direct >= 0 ? direct : source.indexOf(serializedNeedle(needle));
}

describe("Agent Core Request Projection & Volatile Overlays", () => {
  const baseHistory = [
    message("user", "open the file", 1),
    message("assistant", [toolUse("call-1", "read_file", "src/entry.ts")], 2),
    message("user", [toolResult("call-1", "source")], 3),
    message("assistant", [{ type: "text", text: "I inspected it." }], 4),
  ];

  beforeAll(async () => {
    process.env.SELT_CORE_TEST = "1";
    const mod = await import("../../../agent-core/request-projection.ts");
    projectRequest = mod.projectRequest;
    projectPersistedMessages = mod.projectPersistedMessages;
    RequestOverlays = mod.RequestOverlays;
    buildRequestOverlay = mod.buildRequestOverlay;
    userPromptContent = mod.userPromptContent;
  });

  const projection = ({ messages, overlay }: any) => {
    const overlays = new RequestOverlays();
    if (overlay) overlays.capture(messages[0]?.sseq ?? 1, overlay);
    const result = projectRequest({ messages, overlays });
    expect(result).toBeTruthy();
    return result;
  };

  const requestMessages = (result: any) => {
    expect(result?.ok).toBe(true);
    expect(Array.isArray(result.messages)).toBe(true);
    return result.messages;
  };

  const overlayFor = (hostContext = "fresh host state", maxBytes = 64 * 1024) => {
    return buildRequestOverlay({ hostContext, maxBytes });
  };

  it("persists submitted prompt but not volatile overlay", () => {
    const persistedContent = userPromptContent("open the file", [], "ignored host argument");
    expect(JSON.stringify(persistedContent)).not.toContain("working-set");
    const persisted = [message("user", persistedContent, 1)];
    const overlay = overlayFor();
    expect(overlay).toBeTruthy();
    const request = requestMessages(projection({ messages: persisted, overlay }));
    expect(JSON.stringify(persisted)).not.toContain("<working-set>");
    expect(countText(JSON.stringify(request), overlay.text)).toBe(1);
    expect(persisted[0]?.content).toBe("open the file");
  });

  it("produces byte-for-byte stable request projections and exact overlay hash", () => {
    const overlay = overlayFor();
    expect(overlay).toBeTruthy();
    const first = projection({ messages: baseHistory, overlay });
    const second = projection({ messages: baseHistory, overlay });
    const firstRequest = jsonBytes(requestMessages(first));
    const secondRequest = jsonBytes(requestMessages(second));
    expect(firstRequest).toEqual(secondRequest);
    expect(first.messages[0].content).toBe(overlay.text);
    expect(overlay.bytes).toBe(Buffer.byteLength(overlay.text, "utf8"));
    expect(overlay.hash).toBe(createHash("sha256").update(Buffer.from(overlay.text, "utf8")).digest("hex"));
  });

  it("assembles snapshots before provider marker stamping", async () => {
    const { stampHistoryCache } = await import("../../../agent-core/main/anthropic-cache.ts");
    const overlay = overlayFor();
    const projected = projection({ messages: baseHistory, overlay });
    const stamped = stampHistoryCache(projected.messages);
    expect(stamped).toHaveLength(baseHistory.length + 1);
    expect(stamped[0].content).toBe(overlay.text);
    expect(JSON.stringify(stamped.at(-1))).toContain("cache_control");
    expect(JSON.stringify(projected.messages)).not.toContain("cache_control");
  });

  it("enforces exact metadata and the per-snapshot byte cap", () => {
    const overlay = overlayFor("caller overlay");
    const snapshots = new RequestOverlays();
    expect(snapshots.capture(1, overlay)).toEqual(overlay);
    expect(() => snapshots.capture(2, { ...overlay, bytes: overlay.bytes + 1 })).toThrow(/bytes\/hash/);
    const text = "x".repeat(64 * 1024 + 1);
    expect(() => snapshots.capture(2, {
      text, bytes: Buffer.byteLength(text), hash: createHash("sha256").update(text).digest("hex"),
    })).toThrow(/exceeds/);
  });

  it("does not duplicate file inventories into model requests", () => {
    const paths = ["z.ts", "a&b.ts", "m/<tag>.ts", "unicode/árbol.ts"];
    expect(overlayFor("")).toBeNull();

    const overlay = overlayFor("fresh host state");
    expect(overlay).toBeTruthy();
    expect(overlay.text).toContain("fresh host state");
    expect(overlay.text).not.toContain("read-files");
    expect(overlay.text).not.toContain("modified-files");
    for (const path of paths) expect(overlay.text).not.toContain(path);
  });

  it("does not inject empty host context sections", () => {
    expect(overlayFor("")).toBeNull();
    expect(overlayFor(" \n\t ")).toBeNull();
  });

  it("places overlay before persisted history so tool sequences stay append-only", () => {
    const overlay = overlayFor();
    expect(overlay).toBeTruthy();
    const request = requestMessages(projection({ messages: baseHistory, overlay }));
    const serialized = JSON.stringify(request);
    const callAt = indexText(serialized, "call-1");
    const resultAt = indexText(serialized, "source");
    const overlayAt = indexText(serialized, overlay.text);
    expect(callAt).toBeGreaterThanOrEqual(0);
    expect(resultAt).toBeGreaterThan(callAt);
    expect(overlayAt).toBeGreaterThanOrEqual(0);
    expect(overlayAt).toBeLessThan(callAt);
  });

  it("keeps unsigned thinking as assistant text so the next turn can see it", () => {
    const result = projectPersistedMessages({
      messages: [
        message("assistant", [
          { type: "thinking", thinking: "1. auth\n2. security\n3. NPCs" },
          { type: "text", text: "I'll start with those." },
        ], 1),
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.messages[0]?.content).toEqual([
      { type: "text", text: "1. auth\n2. security\n3. NPCs\n" },
      { type: "text", text: "I'll start with those." },
    ]);
    const signed = projectPersistedMessages({
      messages: [message("assistant", [{ type: "thinking", thinking: "secret", signature: "sig" }], 2)],
    });
    expect(signed.ok).toBe(true);
    expect(signed.messages[0]?.content).toEqual([{ type: "thinking", thinking: "secret", signature: "sig" }]);
    const empty = projectPersistedMessages({
      messages: [message("assistant", [{ type: "thinking", thinking: "" }], 3)],
    });
    expect(empty.ok).toBe(true);
    expect(empty.messages[0]?.content).toEqual([]);

    const preserved = projectPersistedMessages({
      messages: [
        message("assistant", [
          { type: "thinking", thinking: "internal reasoning" },
          { type: "thinking", thinking: "" },
          { type: "text", text: "Answer." },
        ], 4),
      ],
      preserveUnsignedThinking: true,
    });
    expect(preserved.ok).toBe(true);
    expect(preserved.messages[0]?.content).toEqual([
      { type: "thinking", thinking: "internal reasoning" },
      { type: "text", text: "Answer." },
    ]);
  });

  it("rejects persisted context blocks", () => {
    const persistedContext = "<working-set>\n<read-files>stale.ts</read-files>\n</working-set>";
    const result = projectPersistedMessages({
      messages: [message("user", [{ type: "text", text: "resume" }, { type: "context", text: persistedContext }], 1)],
    });
    expect(result).toEqual({ ok: false, error: "persisted context block at message 0 is unsupported" });
  });

  it("survives resume, fork, and image materialization without projection duplication", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "agent-core-projection-"));
    try {
      const source = session.coreSessionFile(root, "source");
      const dest = session.coreSessionFile(root, "fork");
      // Session admission locks are transient under parallel workers; retry
      // like session-retention-admission.test.ts before failing.
      let prepared = session.prepareFreshSession(source);
      const deadline = Date.now() + 2000;
      while (!prepared.ok && /busy|admission lock is unreadable/i.test(prepared.error || "") && Date.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        prepared = session.prepareFreshSession(source);
      }
      expect(prepared.ok).toBe(true);
      writeFileSync(join(dirname(source), "resume-img-1.png"), Buffer.from("image-bytes"), { mode: 0o600 });
      const opened = session.SessionWriter.open(source, 0);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error("expected session open to succeed");
      const records = [
        { storageSeq: 1, type: "message", message: { role: "user", content: [{ type: "text", text: "resume" }, { type: "image", source: { type: "file", name: "resume-img-1.png", media_type: "image/png" } }] } },
        { storageSeq: 2, type: "message", message: { role: "assistant", content: [toolUse("fork-call", "read_file", "current.ts")] } },
        { storageSeq: 3, type: "message", message: { role: "user", content: [toolResult("fork-call", "current source")] } },
      ];
      for (const record of records) expect(opened.writer.appendRecord(record).ok).toBe(true);
      opened.writer.close();
      const resumed = await session.replaySessionBundle(source);
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) throw new Error("expected session replay to succeed");
      expect(resumed.messages.length).toBe(3);
      const forked = await session.writeForkedSession(source, dest, 3);
      expect(forked.ok).toBe(true);
      const forkReplay = await session.replaySessionBundle(dest);
      expect(forkReplay.ok).toBe(true);
      if (!forkReplay.ok) throw new Error("expected fork replay to succeed");
      expect(forkReplay.messages.map((m: any) => m.content)).toEqual(resumed.messages.map((m: any) => m.content));
      expect(existsSync(join(dirname(dest), "resume-img-1.png"))).toBe(true);
      const overlay = overlayFor("fresh host state");
      expect(overlay).toBeTruthy();
      const request = requestMessages(projection({ messages: forkReplay.messages, overlay }));
      expect(countText(JSON.stringify(request), overlay.text)).toBe(1);
      expect(JSON.stringify(request)).toContain("current source");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed on incomplete or orphaned tool sequences before overlay injection", () => {
    const incomplete = [message("assistant", [toolUse("open-call", "read_file", "open.ts")], 1)];
    const overlay = overlayFor("fresh host state");
    expect(overlay).toBeTruthy();
    const result = projection({ messages: incomplete, overlay });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/incomplete tool-call sequence/);

    const orphan = [message("user", [toolResult("missing-call")], 1)];
    const orphanResult = projection({ messages: orphan, overlay });
    expect(orphanResult.ok).toBe(false);
    expect(orphanResult.error).toMatch(/no matching call/);

    const unpairedServer = projectPersistedMessages({
      messages: [message("assistant", [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "x" } }], 1)],
    });
    expect(unpairedServer).toEqual({ ok: false, error: "incomplete tool-call sequence: s1" });

    const pairedServer = projectPersistedMessages({
      messages: [message("assistant", [
        { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "x" } },
        { type: "web_search_tool_result", tool_use_id: "s1", content: [] },
      ], 1)],
    });
    expect(pairedServer.ok).toBe(true);
  });

  it("allows an explicit server continuation but never incomplete client calls or interrupting user text", () => {
    const server = message("assistant", [{ type: "server_tool_use", id: "s1", name: "web_search", input: {} }], 1);
    expect(projectPersistedMessages({ messages: [server], allowPendingServerTools: true })).toMatchObject({ ok: true });
    expect(projectPersistedMessages({
      messages: [server, message("assistant", [toolUse("c1", "read_file", "file.txt")], 2)],
      allowPendingServerTools: true,
    })).toEqual({ ok: false, error: "incomplete tool-call sequence: c1" });
    for (const content of ["steering", [{ type: "text", text: "child result" }]]) {
      expect(projectPersistedMessages({
        messages: [server, message("user", content, 2)], allowPendingServerTools: true,
      })).toEqual({ ok: false, error: "user content interrupts an unfinished server tool" });
    }
    expect(projectPersistedMessages({
      messages: [server, message("assistant", [toolUse("c1", "read_file", "file.txt")], 2),
        message("user", [toolResult("c1")], 3)],
      allowPendingServerTools: true,
    })).toMatchObject({ ok: true });
    expect(projectPersistedMessages({
      messages: [server, message("assistant", [{ type: "web_search_tool_result", tool_use_id: "s1", content: [] }], 2),
        message("user", "steering after completion", 3)],
    })).toMatchObject({ ok: true });
  });

  it("strips C1 controls from host context without altering framing", () => {
    const host = "before\u0085after\u009f\nnext";
    const hostOverlay = overlayFor(host);
    expect(hostOverlay).toBeTruthy();
    expect(hostOverlay.text).not.toContain("\u0085");
    expect(hostOverlay.text).not.toContain("\u009f");
    expect(hostOverlay.text).toContain("beforeafter\nnext");
  });

  it("keeps overlay bytes/hash single-pass consistent on multi-byte truncation", () => {
    const host = "😀".repeat(1024);
    const overlay = overlayFor(host, 1024);
    expect(overlay).toBeTruthy();
    expect(overlay.bytes).toBe(Buffer.byteLength(overlay.text, "utf8"));
    expect(overlay.bytes).toBeLessThanOrEqual(1024);
    expect(overlay.hash).toBe(createHash("sha256").update(Buffer.from(overlay.text, "utf8")).digest("hex"));
    expect(overlay.text).not.toContain("�");
  });

  it("hashes whitespace-only host variants identically", () => {
    const a = overlayFor("fresh host state");
    const b = overlayFor("  fresh host state  \n");
    const c = overlayFor("\n\tfresh host state\n");
    expect(a).toBeTruthy();
    expect(b?.hash).toBe(a?.hash);
    expect(c?.hash).toBe(a?.hash);
    expect(b?.bytes).toBe(a?.bytes);
  });
});
