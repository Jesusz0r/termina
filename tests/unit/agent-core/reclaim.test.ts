import { describe, it, expect } from "vitest";
import * as reclaim from "../../../agent-core/reclaim.ts";
import * as session from "../../../agent-core/session.ts";

const {
  estimateReclaimTokens,
  makePruneRevision,
  manualPruneCacheGuard,
  planManualPruneStubs,
  planPruneStubs,
  pruneCooldownHolds,
  recoveryPlan,
} = reclaim;
const { applySessionRecord, createReplayState, sessionBlockBytes, sessionBlockHash, validateSessionReclaimReceipt } = session;

describe("Agent Core Reclaim Contract", () => {
  const largeUnicode = `${"x".repeat(2_200)}${"é".repeat(48)}\nline two\n`;
  const sourceBlock = {
    type: "tool_result",
    tool_use_id: "tool-41",
    tool: "read_file",
    content: largeUnicode,
    chars: largeUnicode.length,
    repro: "read_file src/a.ts",
  };
  const sourceBytes = sessionBlockBytes(sourceBlock);
  const sourceHash = sessionBlockHash(sourceBlock);

  const messages = [
    { role: "assistant", sseq: 41, tokens: 3_500, content: [sourceBlock] },
    {
      role: "assistant",
      sseq: 42,
      tokens: 3_500,
      content: [{ type: "tool_result", tool: "grep", content: "y".repeat(2_400), repro: "grep 'needle' src" }],
    },
    { role: "user", sseq: 50, tokens: 100, content: "recent one" },
    { role: "user", sseq: 51, tokens: 100, content: "recent two" },
  ];

  const plannerOptions = {
    systemTokens: 100,
    toolSchemaTokens: 200,
    usable: 10_000,
    protectTokens: 0,
    fillTokens: 10_000,
  };

  it("preserves the session character measurement contract", () => {
    expect(session.sessionBlockChars({ type: "text", text: "é🙂" })).toBe(3);
    expect(session.sessionBlockChars({ type: "text", text: "ignored", chars: 12 })).toBe(12);
    expect(session.sessionBlockChars({ type: "tool_result", content: { text: "x" } })).toBe(15);
    expect(session.sessionBlockChars({ type: "tool_use", input: { n: 1 } })).toBe(7);
    expect(session.sessionBlockChars({ type: "thinking", thinking: "abc" })).toBe(3);
    expect(session.sessionBlockChars({ type: "image" })).toBe(8000);
    expect(session.sessionBlockChars({ type: "unknown" })).toBe(0);
  });

  it("exports frozen planner and computes deterministic estimates", () => {
    expect(typeof planPruneStubs).toBe("function");
    const first = estimateReclaimTokens(largeUnicode);
    expect(typeof first).toBe("number");
    expect(Number.isSafeInteger(first)).toBe(true);
    expect(first).toBeGreaterThan(0);
    expect(first).toBe(estimateReclaimTokens(largeUnicode));
  });

  it("plans prune stubs with source-addressed oldest-first picks", () => {
    const plan = planPruneStubs(messages as any, plannerOptions);
    expect(plan.map((pick) => [pick.sseq, pick.blockIndex, pick.action])).toEqual([
      [41, 0, "stub"],
      [42, 0, "stub"],
    ]);

    const first = plan[0];
    expect(first?.original).toEqual({
      type: "tool_result",
      chars: sourceBlock.chars,
      bytes: sourceBytes,
      sha256: sourceHash,
    });
    expect(first?.fallback?.source).toBe("session-record");
    expect(first?.fallback?.tool).toBe("read_file");
    expect(first?.fallback?.repro).toBe("read_file src/a.ts");
    expect(first?.reclaimedTokens).toBeGreaterThan(0);
    expect(plan.every((pick) => pick.sseq < 50)).toBe(true);
    expect(planPruneStubs([...messages].reverse() as any, plannerOptions)).toEqual(plan);
  });

  it("includes tool-schema tokens in high-water decision", () => {
    const context = [
      { role: "assistant", sseq: 1, tokens: 7_100, content: [{ type: "tool_result", tool: "read_file", content: largeUnicode }] },
      { role: "user", sseq: 2, tokens: 100, content: "recent one" },
      { role: "user", sseq: 3, tokens: 100, content: "recent two" },
    ];
    const withSchema = planPruneStubs(context as any, { systemTokens: 100, toolSchemaTokens: 1_000, usable: 10_000, protectTokens: 0 });
    const withoutSchema = planPruneStubs(context as any, { systemTokens: 100, toolSchemaTokens: 0, usable: 10_000, protectTokens: 0 });
    expect(withSchema.length).toBeGreaterThan(0);
    expect(withoutSchema.length).toBe(0);
  });

  it("preserves original source block index", () => {
    const target = planPruneStubs([
      {
        role: "assistant",
        sseq: 60,
        tokens: 8_500,
        content: [{ type: "text", text: "keep" }, { type: "text", text: "also keep" }, { ...sourceBlock }],
      },
      { role: "user", sseq: 61, tokens: 100, content: "recent one" },
      { role: "user", sseq: 62, tokens: 100, content: "recent two" },
    ] as any, { systemTokens: 0, usable: 10_000, protectTokens: 0 });
    expect(target[0]?.sseq).toBe(60);
    expect(target[0]?.blockIndex).toBe(2);
  });

  it("rejects malformed message blocks instead of filtering them and shifting source indexes", () => {
    const target = planPruneStubs([
      { role: "assistant", sseq: 60, tokens: 8_500, content: [null, { ...sourceBlock }] },
      { role: "user", sseq: 61, tokens: 100, content: "recent one" },
      { role: "user", sseq: 62, tokens: 100, content: "recent two" },
    ], { systemTokens: 0, usable: 10_000, protectTokens: 0 });
    expect(target).toEqual([]);
  });

  it("handles redacted_thinking as a droppable block", () => {
    const redacted = {
      type: "redacted_thinking",
      data: "opaque-".repeat(500),
      signature: "sig",
    };
    const redactedPlan = planPruneStubs([
      { role: "assistant", sseq: 70, tokens: 9_000, content: [redacted, { type: "text", text: "visible" }] },
      { role: "user", sseq: 71, tokens: 100, content: "recent one" },
      { role: "user", sseq: 72, tokens: 100, content: "recent two" },
    ] as any, { systemTokens: 0, usable: 10_000, protectTokens: 0 });
    expect(redactedPlan[0]?.action).toBe("drop");
    expect(redactedPlan[0]?.original).toEqual({
      type: "redacted_thinking",
      chars: JSON.stringify(redacted).length,
      bytes: sessionBlockBytes(redacted as any),
      sha256: sessionBlockHash(redacted as any),
    });
    expect(redactedPlan[0]?.fallback).toEqual({
      source: "session-record",
      tool: "redacted_thinking",
      repro: null,
    });
  });

  it("keeps multiple drop targets session-safe within one message", () => {
    const got = planPruneStubs([
      {
        role: "assistant",
        sseq: 73,
        tokens: 20_000,
        content: [
          { type: "thinking", thinking: "a".repeat(3_000) },
          { type: "thinking", thinking: "b".repeat(3_000) },
          { type: "text", text: "visible" },
        ],
      },
      { role: "user", sseq: 74, tokens: 100, content: "recent one" },
      { role: "user", sseq: 75, tokens: 100, content: "recent two" },
    ] as any, { systemTokens: 0, usable: 10_000, protectTokens: 0, fillTokens: 20_000 });
    expect(got.filter((pick) => pick.sseq === 73 && pick.action === "drop").length).toBe(1);
  });

  it("validates prune revision and applies durable revision to session replay", () => {
    const plan = planPruneStubs(messages as any, plannerOptions);
    const pick = plan[0]!;
    const revision = makePruneRevision("rev-7", [pick]);
    const receipt = revision.targets[0]!;

    expect(revision.type).toBe("revision");
    expect(revision.kind).toBe("prune");
    expect(revision.revisionId).toBe("rev-7");
    expect(revision.targets.length).toBe(1);

    const normalized = validateSessionReclaimReceipt(revision as any);
    expect(normalized.ok).toBe(true);
    expect(receipt.sseq).toBe(41);
    expect(receipt.blockIndex).toBe(0);
    expect(receipt.action).toBe("stub");
    expect(receipt.revisionId).toBe("rev-7");

    const state = session.createReplayState();
    expect(session.applySessionRecord(state, {
      storageSeq: 41,
      type: "message",
      message: { role: "assistant", content: [sourceBlock] },
    } as any)).toEqual({ ok: true });
    expect(session.applySessionRecord(state, { storageSeq: 42, ...revision } as any)).toEqual({ ok: true });
    const firstBlock = state.messages[0]?.content[0];
    expect(typeof firstBlock !== "string" && firstBlock?.stubbed).toBe(true);

    expect(recoveryPlan(receipt as any)).toEqual({
      source: "session-record",
      revisionId: "rev-7",
      sseq: 41,
      blockIndex: 0,
      expectedHash: sourceHash,
      expectedBytes: sourceBytes,
      tool: "read_file",
      repro: "read_file src/a.ts",
    });

    const forked = { ...receipt, sseq: 99, sourceSseq: 41 };
    expect(recoveryPlan(forked as any)?.sseq).toBe(41);
  });

  it("rejects a changed character count even when source bytes and hash match", () => {
    const revision = makePruneRevision("rev-chars", [planPruneStubs(messages, plannerOptions)[0]!]);
    revision.targets[0]!.original.chars += 1;
    expect(validateSessionReclaimReceipt(revision).ok).toBe(true);
    const state = session.createReplayState();
    expect(session.applySessionRecord(state, {
      storageSeq: 41, type: "message", message: { role: "assistant", content: [sourceBlock] },
    })).toEqual({ ok: true });
    expect(session.applySessionRecord(state, { storageSeq: 42, ...revision })).toEqual({
      ok: false, error: "recovery hash mismatch",
    });
    expect(state.messages[0]!.content).toEqual([sourceBlock]);
    expect(state.recoveries.size).toBe(0);
  });

  it("fails closed on malformed receipts, overflow, and invalid inputs", () => {
    expect(() => planPruneStubs(messages as any, null as any)).not.toThrow();
    expect(planPruneStubs(messages as any, null as any)).toEqual([]);
    expect(planPruneStubs([
      messages[0],
      { ...messages[1], sseq: messages[0]!.sseq },
      ...messages.slice(2),
    ] as any, plannerOptions)).toEqual([]);

    expect(planPruneStubs(messages as any, {
      systemTokens: Number.MAX_VALUE,
      usable: 10_000,
      protectTokens: 0,
      fillTokens: Number.MAX_VALUE,
    })).toEqual([]);

    const plan = planPruneStubs(messages as any, plannerOptions);
    const pick = plan[0]!;
    const revision = makePruneRevision("rev-7", [pick]);
    const receipt = revision.targets[0]!;

    expect(validateSessionReclaimReceipt({ ...revision, targets: [{ ...receipt, original: { ...receipt.original, sha256: "not-a-sha256" } }] } as any).ok).toBe(false);
    expect(validateSessionReclaimReceipt({ ...revision, targets: [{ ...receipt, sseq: 0 }] } as any).ok).toBe(false);
    expect(validateSessionReclaimReceipt({ ...revision, targets: [{ ...receipt, blockIndex: -1 }] } as any).ok).toBe(false);
    expect(validateSessionReclaimReceipt({ ...revision, targets: [{ ...receipt, action: "replace" }] } as any).ok).toBe(false);

    expect(() => makePruneRevision("rev-empty", [])).toThrow();
    expect(() => makePruneRevision("rev\n", [pick])).toThrow();
    expect(() => makePruneRevision("rev/bad", [pick])).toThrow();
    expect(() => makePruneRevision("rev-dup", [pick, pick])).toThrow();
    expect(() => makePruneRevision("rev-too-many", Array.from({ length: 257 }, (_, index) => ({ ...pick, sseq: index + 1 })))).toThrow();
  });

  it("paces back-to-back prunes by token growth, not turn count", () => {
    // Prune reclaimed 20k at level 60k; small regrowth holds, large releases.
    const cooldown = { baseTotal: 60_000, reclaimedTokens: 20_000 };
    expect(pruneCooldownHolds(cooldown, 60_000, 5_000)).toBe(true);
    expect(pruneCooldownHolds(cooldown, 70_000, 5_000)).toBe(true);
    expect(pruneCooldownHolds(cooldown, 85_000, 5_000)).toBe(true);
    expect(pruneCooldownHolds(cooldown, 85_001, 5_000)).toBe(false);
    expect(pruneCooldownHolds(cooldown, 200_000, 5_000)).toBe(false);
    // Zero regrowth still holds: the prune just happened.
    expect(pruneCooldownHolds(cooldown, 60_000, 0)).toBe(true);
  });

  it("releases the cooldown fail-open on shrink or invalid input", () => {
    const cooldown = { baseTotal: 60_000, reclaimedTokens: 20_000 };
    // History shrank (summarize/truncate/clear): new baseline, not growth.
    expect(pruneCooldownHolds(cooldown, 40_000, 5_000)).toBe(false);
    expect(pruneCooldownHolds(null, 70_000, 5_000)).toBe(false);
    expect(pruneCooldownHolds(undefined, 70_000, 5_000)).toBe(false);
    expect(pruneCooldownHolds({ baseTotal: NaN, reclaimedTokens: 1 }, 70_000, 5_000)).toBe(false);
    expect(pruneCooldownHolds({ baseTotal: 60_000, reclaimedTokens: -1 }, 70_000, 5_000)).toBe(false);
    expect(pruneCooldownHolds(cooldown, NaN, 5_000)).toBe(false);
    expect(pruneCooldownHolds(cooldown, 70_000, -1)).toBe(false);
  });

  it("plans model-initiated prune stubs below HIGH_WATER while protecting recent messages", () => {
    const manual = planManualPruneStubs(messages as any, { protectRecentMessages: 2 });
    expect(manual.map((pick) => [pick.sseq, pick.blockIndex, pick.action])).toEqual([
      [41, 0, "stub"],
      [42, 0, "stub"],
    ]);

    const revision = makePruneRevision("rev-manual", manual);
    const replay = createReplayState();
    for (const msg of messages) {
      applySessionRecord(replay, { type: "message", storageSeq: msg.sseq, message: { role: msg.role, content: msg.content } } as any);
    }
    const applied = applySessionRecord(replay, { ...revision, storageSeq: 60 });
    expect(applied.ok).toBe(true);
    expect(
      replay.messages.slice(0, 2).every((m) => typeof m.content !== "string" && Boolean((m.content[0] as any)?.stubbed)),
    ).toBe(true);

    expect(planManualPruneStubs([
      { role: "user", sseq: 1, content: "hi" },
      { role: "assistant", sseq: 2, content: [{ type: "tool_result", tool: "read_file", content: largeUnicode }] },
    ], { protectRecentMessages: 2 })).toEqual([]);
  });

  it("protects a warm prompt cache from low-fill small prunes while allowing cold, high-pressure, or high-payoff prunes", () => {
    const base = {
      reclaimedTokens: 3_000,
      contextTokens: 25_000,
      usableTokens: 100_000,
      cacheReadTokens: 20_000,
      cacheReadShare: 0.9,
      noiseFloorTokens: 1_024,
    };

    expect(manualPruneCacheGuard(base)).toMatchObject({ allow: false });
    expect(manualPruneCacheGuard({ ...base, cacheReadTokens: null })).toEqual({ allow: true });
    expect(manualPruneCacheGuard({ ...base, cacheReadShare: null })).toEqual({ allow: true });
    expect(manualPruneCacheGuard({ ...base, cacheReadTokens: 900 })).toEqual({ allow: true });
    expect(manualPruneCacheGuard({ ...base, cacheReadShare: 0.4 })).toEqual({ allow: true });
    expect(manualPruneCacheGuard({ ...base, contextTokens: 50_000 })).toEqual({ allow: true });
    expect(manualPruneCacheGuard({ ...base, reclaimedTokens: 10_000 })).toEqual({ allow: true });
  });
});
