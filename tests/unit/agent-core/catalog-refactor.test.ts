import { describe, expect, it } from "vitest";
import { MODEL_LIST_CAP, parseModelsPayload } from "../../../agent-core/models.ts";

describe("catalog provider policy composition", () => {
  it.each(["openai", "anthropic", "openai-codex", "google", "xai", "openrouter", "github-copilot", "opencode-go", "opencode-zen"] as const)(
    "rejects malformed %s envelopes and id-less rows in the parser", (provider) => {
      for (const value of [null, [], [{ id: "fixture" }], {}, { data: {} }, { models: {} }, { data: [{}] }, { models: [{}] }, { data: [null] }, { models: [[]] }]) {
        expect(() => parseModelsPayload(value, provider)).toThrow("models: invalid response");
      }
    },
  );

  
  
  it("does not coerce unused Copilot limits for other providers or top-level contexts", () => {
    const capabilities = { limits: { max_context_window_tokens: { toString: "malformed" } } };
    expect(parseModelsPayload({ data: [{ id: "gpt-4o", context_length: 128000, capabilities }] }, "openai"))
      .toEqual([{ id: "gpt-4o", context: 128000 }]);
    expect(parseModelsPayload({ data: [{ id: "gpt-4o", context_length: 96000, capabilities }] }, "github-copilot"))
      .toEqual([{ id: "gpt-4o", context: 96000 }]);
    expect(parseModelsPayload({ data: [{ id: "gpt-4o", visibility: "hide", capabilities }] }, "openai-codex"))
      .toEqual([]);
  });

  it.each([true, [128000], {}, { toString: "malformed" }].map((value) => ({ value })))("rejects non-scalar numeric metadata $value without coercion", ({ value }) => {
    expect(parseModelsPayload({ data: [{ id: "gpt-4o", capabilities: { limits: { max_prompt_tokens: value } } }] }, "github-copilot"))
      .toEqual([{ id: "gpt-4o" }]);
    expect(parseModelsPayload({ data: [{ id: "gpt-4o", context_length: value, top_provider: { max_completion_tokens: value } }] }, "openai"))
      .toEqual([{ id: "gpt-4o" }]);
  });

  it("preserves numeric-string catalog limits", () => {
    expect(parseModelsPayload({ data: [{ id: "gpt-4o", capabilities: { limits: { max_prompt_tokens: "32000" } } }] }, "github-copilot"))
      .toEqual([{ id: "gpt-4o", context: 32000 }]);
    expect(parseModelsPayload({ data: [{ id: "gpt-4o", context_length: "128000", top_provider: { max_completion_tokens: "64000" } }] }, "openai"))
      .toEqual([{ id: "gpt-4o", context: 128000, outputLimit: 64000 }]);
  });

  
  
  
  
  
  
  
  it("applies generic filtering, duplicate handling and caps with permissive provider policies", () => {
    const rows = [{ id: "text-embedding-3-small" }, { id: "big-pickle" },
      { id: "big-pickle" }, { id: "x".repeat(201) },
      ...Array.from({ length: MODEL_LIST_CAP + 5 }, (_, i) => ({ id: `custom-${i}` })),
    ];
    const models = parseModelsPayload({ data: rows }, "opencode-go");
    expect(models).toHaveLength(MODEL_LIST_CAP);
    expect(models[0]).toEqual({ id: "big-pickle" });
    expect(models.at(-1)).toEqual({ id: `custom-${MODEL_LIST_CAP - 2}` });
  });
});
