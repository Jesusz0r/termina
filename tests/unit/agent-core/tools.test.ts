import { describe, expect, it } from "vitest";

import { formatTurnMeter, toolResultsWithNote } from "../../../agent-core/main.ts";
import { done, toolOutcomeTraceFields, toolResult } from "../../../agent-core/main/tools.ts";
import {
  MCP_RESULT_BYTES,
  createMcpContinuation,
  normalizeMcpCallResult,
} from "../../../agent-core/mcp.ts";

const mcpUse = { id: "call-1", name: "mcp_echo_echo", input: { text: "hi" } };

describe("done() tool outcomes (#373)", () => {
  it("builds a tool_result envelope from a string without inventing cancellationScope", () => {
    const use = { id: "1", name: "bash", input: { command: "true" } };
    const outcome = done(use, "ok");
    expect(outcome.result).toEqual(toolResult(use, "ok"));
    expect(outcome.isError).toBe(false);
    expect(outcome.bounded).toMatchObject({
      state: "complete",
      direction: "head",
      truncated: false,
    });
    expect(outcome.cancellationScope).toBeUndefined();
    expect(outcome.repro).toBe("bash 'true'");
  });

  it("forwards bounded metadata, continuation, and cancellationScope from MCP tool text", () => {
    const continuation = createMcpContinuation("echo", "echo");
    const got = normalizeMcpCallResult(
      { content: [{ type: "text", text: "x".repeat(MCP_RESULT_BYTES + 1) }] },
      continuation,
    );
    const outcome = done(mcpUse, got);
    expect(outcome.result).toEqual(toolResult(mcpUse, got.content));
    expect(outcome.isError).toBe(got.isError);
    expect(outcome.bounded).toEqual({
      state: got.state,
      direction: got.direction,
      limitBytes: got.limitBytes,
      inputBytes: got.inputBytes,
      retainedBytes: got.retainedBytes,
      omittedBytes: got.omittedBytes,
      outputBytes: got.outputBytes,
      truncated: got.truncated,
    });
    expect(outcome.cancellationScope).toBe("none");
    expect(outcome.continuation).toEqual(got.continuation);
    expect(outcome.repro).toBeNull();
    expect(got.truncated).toBe(true);
  });

  it("preserves connection cancellationScope through the constructor", () => {
    const got = normalizeMcpCallResult({
      isError: true,
      content: [{ type: "text", text: "error: mcp echo: interrupted" }],
    });
    const outcome = done(mcpUse, { ...got, cancellationScope: "connection" });
    expect(outcome.isError).toBe(true);
    expect(outcome.cancellationScope).toBe("connection");
    expect(outcome.bounded).toMatchObject({
      state: got.state,
      direction: got.direction,
      truncated: got.truncated,
    });
    expect(toolOutcomeTraceFields(outcome).cancellationScope).toBe("connection");
  });
});

describe("turn meter and tool result notes", () => {
  it("formats elapsed seconds/minutes and omits cost when unavailable", () => {
    expect(formatTurnMeter({
      turn: 3,
      contextTokens: 12_400,
      maxContext: 200_000,
      totalUsd: 0.0425,
      elapsedMs: 18_400,
    })).toBe("[meter] turn 3 | ctx ~12.4K/200K (6%) | $0.0425 | 18s");

    expect(formatTurnMeter({
      turn: 0,
      contextTokens: Number.NaN,
      maxContext: 0,
      totalUsd: null,
      elapsedMs: 150_000,
    })).toBe("[meter] turn 1 | ctx ~0/1 (0%) | 2.5m");
  });

  it("attaches meter notes as sibling text normally and nested when server tools are pending", () => {
    const base = [{ type: "tool_result", tool_use_id: "c1", content: "ok" }];
    expect(toolResultsWithNote(base, [], "[meter] turn 1 | ctx ~1K/200K (1%) | 1s")).toEqual([
      base[0],
      { type: "text", text: "[meter] turn 1 | ctx ~1K/200K (1%) | 1s" },
    ]);

    const pendingServer = [{ type: "server_tool_use", id: "srv-1", name: "web_search" }];
    expect(toolResultsWithNote(base, pendingServer, "[meter] turn 1 | ctx ~1K/200K (1%) | 1s")).toEqual([
      {
        type: "tool_result",
        tool_use_id: "c1",
        content: [
          { type: "text", text: "ok" },
          { type: "text", text: "[meter] turn 1 | ctx ~1K/200K (1%) | 1s" },
        ],
      },
    ]);
  });
});

