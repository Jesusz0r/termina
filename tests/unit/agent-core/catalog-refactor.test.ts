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

  it("allows OpenRouter to parse beyond MODEL_LIST_CAP up to its higher policy cap", () => {
    const rows = Array.from({ length: MODEL_LIST_CAP + 50 }, (_, i) => ({ id: `org/model-${i}` }));
    const models = parseModelsPayload({ data: rows }, "openrouter");
    expect(models).toHaveLength(MODEL_LIST_CAP + 50);
    expect(models.at(-1)).toEqual({ id: `org/model-${MODEL_LIST_CAP + 49}` });
  });

  it("parses OpenCode Go and Zen metadata and filters non-chat rows", () => {
    const models = parseModelsPayload({
      data: [
        { id: "jev-1.14", type: "decision" },
        { id: "text-emb-v1", type: "embedding" },
        { id: "img-gen-1", type: "image" },
        {
          id: "deepseek-v4.1-flash",
          type: "chat",
          recommended_api: "chat-completions",
          limit: { context: 1_000_000, output: 384_000 },
          capabilities: { reasoning: { supported: true, effort: ["low", "high", "max"] } },
        },
        {
          id: "muse-ember-1.1-free",
          type: "chat",
          recommended_api: "responses",
          limit: { context: 262_144, output: 131_072 },
          capabilities: { reasoning: { supported: true, effort: ["minimal", "low", "medium", "high", "xhigh", "max"] } },
        },
        {
          id: "mimo-v2.6-flash",
          recommended_api: "interactions",
          capabilities: { reasoning: { supported: true } },
        },
        {
          id: "claude-sonnet-4-6",
          type: "chat",
          recommended_api: "messages",
          capabilities: { reasoning: { supported: false } },
        },
      ],
    }, "opencode-zen");

    expect(models).toEqual([
      {
        id: "deepseek-v4.1-flash",
        context: 1_000_000,
        outputLimit: 384_000,
        supportedEndpoints: ["/chat/completions"],
        reasoningLevels: ["low", "high", "max"],
        reasoningSupported: true,
      },
      {
        id: "muse-ember-1.1-free",
        context: 262_144,
        outputLimit: 131_072,
        supportedEndpoints: ["/responses"],
        reasoningLevels: ["minimal", "low", "medium", "high", "xhigh", "max"],
        reasoningSupported: true,
      },
      {
        id: "mimo-v2.6-flash",
        supportedEndpoints: ["/generateContent"],
        reasoningSupported: true,
      },
      {
        id: "claude-sonnet-4-6",
        supportedEndpoints: ["/messages"],
        reasoningSupported: false,
      },
    ]);
  });
});
