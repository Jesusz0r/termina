import { describe, it, expect } from "vitest";
import * as compat from "../../../agent-core/openai-compat.ts";
import * as capabilities from "../../../agent-core/models/capabilities.ts";
import { jitterRetryDelayMs, retryAfter } from "../../../agent-core/main/retry-after.ts";
import { claudeThinkingApi } from "../../../agent-core/models/families/anthropic.ts";

// Refs #203: models/protocol hardening batch.

function streamFromString(value: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(value);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

describe("google tool-result id fallback (refs #203 item 2)", () => {
  for (const alias of ["tool_use_id", "toolUseId", "call_id", "id"] as const) {
    it(`resolves tool results by ${alias}`, () => {
      const body = compat.googleGenerateBody(
        "",
        [
          { role: "assistant", content: [{ type: "tool_use", id: "call-1", name: "lookup", input: { q: "x" } }] },
          { role: "user", content: [{ type: "tool_result", [alias]: "call-1", content: "found" }] },
        ],
        [],
      );
      const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      const responses = contents.flatMap((c) => c.parts).filter((p) => "functionResponse" in p);
      expect(responses).toHaveLength(1);
      expect((responses[0]!.functionResponse as Record<string, unknown>).name).toBe("lookup");
    });
  }
});

describe("gemini 2.5 thinking control (refs #203 item 4)", () => {
  it("sends reasoning_effort (not thinking_level) for 2.5 on the compat endpoint", () => {
    const body = compat.completionsBody(
      "gemini-2.5-flash",
      "sys",
      [{ role: "user", content: "hi" }],
      [],
      "max_tokens",
      { provider: "google", reasoningEffort: "low", googleThinking: true },
    );
    expect(body.reasoning_effort).toBe("low");
    expect(body.extra_body).toBeUndefined();
  });

  it("keeps thinking_level for gemini 3+", () => {
    const body = compat.completionsBody(
      "gemini-3.7-flash",
      "sys",
      [{ role: "user", content: "hi" }],
      [],
      "max_tokens",
      { provider: "google", reasoningEffort: "low", googleThinking: true },
    );
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.extra_body).toEqual({ google: { thinking_config: { thinking_level: "low", include_thoughts: true } } });
  });
});

describe("unknown claude ids default to adaptive (refs #203 item 5)", () => {
  it("keeps extended-thinking-only generations on budget", () => {
    for (const model of ["claude-opus-4-5", "claude-sonnet-4-5", "claude-haiku-4-5", "claude-opus-4.5", "claude-sonnet-4-1"]) {
      expect(claudeThinkingApi(model), model).toBe("budget");
    }
  });

  it("sends unknown and future ids to adaptive instead of deprecated budget", () => {
    for (const model of ["claude-haiku-5", "claude-opus-4-9", "claude-sonnet-6", "claude-sonnet", "claude-mythos-preview"]) {
      expect(claudeThinkingApi(model), model).toBe("adaptive");
    }
  });

  it("keeps known adaptive generations and pre-thinking models", () => {
    for (const model of ["claude-opus-4-6", "claude-sonnet-4-6", "claude-opus-4-7", "claude-opus-4-8", "claude-sonnet-5", "claude-opus-5"]) {
      expect(claudeThinkingApi(model), model).toBe("adaptive");
    }
    expect(claudeThinkingApi("claude-3-7-sonnet")).toBe("none");
    expect(claudeThinkingApi("gpt-5.6-sol")).toBe("none");
  });
});

describe("glm effort gated on protocol (refs #203 item 7)", () => {
  it("offers no levels where the wire value is dropped", () => {
    expect(capabilities.usesModelEffort("opencode-zen", "glm-5.2", "anthropic-messages")).toBe(false);
    expect(capabilities.supportedEffortLevels("opencode-zen", "glm-5.2", "anthropic-messages")).toEqual(["off"]);
    expect(capabilities.reasoningEffortFor("opencode-zen", "glm-5.2", "high", "anthropic-messages")).toBeUndefined();
    expect(capabilities.usesModelEffort("opencode-zen", "glm-5.2", "google-generate")).toBe(false);
  });

  it("keeps the completions and responses rows", () => {
    expect(capabilities.supportedEffortLevels("opencode-zen", "glm-5.2", "openai-completions")).toEqual(["high", "max"]);
    expect(capabilities.supportedEffortLevels("openrouter", "z-ai/glm-5.2", "openai-responses")).toEqual(["high", "xhigh"]);
    expect(capabilities.reasoningEffortFor("opencode-zen", "glm-5.2", "high", "openai-completions")).toBe("high");
  });
});

describe("empty finish reasons ignored (refs #203 item 9)", () => {
  it("ignores empty completions finish_reason like null", () => {
    const empty = compat.completionResultFromEvents([{ choices: [{ delta: {}, finish_reason: "" }] }], () => {}, 0);
    expect(empty.stopReason).toBeNull();
    const missing = compat.completionResultFromEvents([{ choices: [{ delta: {}, finish_reason: null }] }], () => {}, 0);
    expect(missing.stopReason).toBeNull();
    const stop = compat.completionResultFromEvents([{ choices: [{ delta: {}, finish_reason: "stop" }] }], () => {}, 0);
    expect(stop.stopReason).toBe("stop");
  });

  it("ignores empty google finishReason", () => {
    const empty = compat.googleResultFromEvents([{ candidates: [{ finishReason: "" }] }], () => {}, 0);
    expect(empty.stopReason).toBeNull();
    const stop = compat.googleResultFromEvents([{ candidates: [{ finishReason: "STOP" }] }], () => {}, 0);
    expect(stop.stopReason).toBe("STOP");
  });
});

describe("sse eof tails (refs #203 item 10)", () => {
  it("still requires a terminal event when only garbage arrives", async () => {
    await expect(compat.readSseJson(streamFromString("event: unfinished\n"))).rejects.toThrow(/terminal/i);
  });

  it("aborts an idle SSE stream and preserves already parsed events for salvage", async () => {
    const encoder = new TextEncoder();
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"step 1"}}]}\n'));
      },
    });
    let caught: unknown;
    try {
      await compat.readSseJson(stalled, undefined, undefined, 30);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(compat.ProviderSseError);
    expect((caught as Error).message).toBe(compat.SSE_IDLE_TIMEOUT_MESSAGE);
    expect((caught as InstanceType<typeof compat.ProviderSseError>).events).toHaveLength(1);
  });

  it("resets the SSE idle timeout on every arriving chunk", async () => {
    const encoder = new TextEncoder();
    const active = new ReadableStream<Uint8Array>({
      async start(controller) {
        const chunks = [
          'data: {"choices":[{"delta":{"content":"a"}}]}\n',
          'data: {"choices":[{"delta":{"content":"b"}}]}\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n',
          "data: [DONE]\n",
        ];
        for (const chunk of chunks) {
          await new Promise((r) => setTimeout(r, 15));
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    const events = await compat.readSseJson(active, undefined, undefined, 40);
    expect(events).toHaveLength(3);
  });
});

describe("opus 4.5 composes effort with budget (refs #203 item 11)", () => {
  it("sends both budget and effort for opus 4.5", () => {
    expect(capabilities.thinkingRequestFor("anthropic", "claude-opus-4-5", "high", "anthropic-messages"))
      .toEqual({ type: "enabled", budget_tokens: 16384 });
    expect(capabilities.adaptiveEffortFor("anthropic", "claude-opus-4-5", "high", "anthropic-messages")).toBe("high");
    expect(capabilities.adaptiveEffortFor("anthropic", "claude-opus-4-5", "minimal", "anthropic-messages")).toBe("low");
    expect(capabilities.adaptiveEffortFor("anthropic", "claude-opus-4-5", "off", "anthropic-messages")).toBeUndefined();
  });

  it("keeps other budget models on budget alone", () => {
    expect(capabilities.adaptiveEffortFor("anthropic", "claude-sonnet-4-5", "high", "anthropic-messages")).toBeUndefined();
    expect(capabilities.adaptiveEffortFor("anthropic", "claude-haiku-4-5", "high", "anthropic-messages")).toBeUndefined();
  });
});

describe("retry-after hardening (408/409, retry-after-ms, x-should-retry, jitter)", () => {
  const hdrs = (map: Record<string, string>) => ({
    get: (name: string) => map[name.toLowerCase()] ?? null,
  });

  it("retries 408 and 409 and honors retry-after-ms and x-should-retry", () => {
    expect(retryAfter(408, hdrs({}), 0)).toBe(1_000);
    expect(retryAfter(409, hdrs({}), 1)).toBe(2_000);
    expect(retryAfter(409, hdrs({}), 2)).toBeNull();
    expect(retryAfter(429, hdrs({ "retry-after-ms": "250.4", "retry-after": "5" }), 0)).toBe(251);
    expect(retryAfter(429, hdrs({ "x-should-retry": "false" }), 0)).toBeNull();
    expect(retryAfter(418, hdrs({ "x-should-retry": "true" }), 0)).toBe(1_000);
  });

  it("applies bounded negative jitter without zeroing positive delays", () => {
    expect(jitterRetryDelayMs(0, () => 0.5)).toBe(0);
    expect(jitterRetryDelayMs(1_000, () => 0)).toBe(1_000);
    expect(jitterRetryDelayMs(1_000, () => 1)).toBe(750);
    expect(jitterRetryDelayMs(1, () => 1)).toBe(1);
  });
});

