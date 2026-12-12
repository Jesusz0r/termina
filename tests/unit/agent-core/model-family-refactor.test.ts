import { describe, expect, it } from "vitest";
import { zenWireProtocol } from "../../../agent-core/auth/providers/opencode-zen.ts";
import {
  adaptiveEffortFor,
  catalogSupportsReasoning,
  clampEffortLevel,
  effectiveEffortFor,
  effortControlFor,
  isReasoningEffortRejected,
  postVerificationEffort,
  reasoningEffortFor,
  resolveReasoningLevels,
  stripReasoningEffortFromBody,
  supportedEffortLevels,
  thinkingRequestFor,
  usesModelEffort,
} from "../../../agent-core/models/capabilities.ts";
import { museSparkReasoningFamily } from "../../../agent-core/models/families/muse-spark.ts";
import { openaiResponsesReasoningFamily } from "../../../agent-core/models/families/openai.ts";

describe("family helpers are the only model-family identity", () => {
  
  
  it("routes Zen wire protocols through family helpers", () => {
    expect(zenWireProtocol("claude-sonnet-4-5")).toBe("anthropic-messages");
    expect(zenWireProtocol("gpt-5.6-sol")).toBe("openai-responses");
    expect(zenWireProtocol("codex-mini-latest")).toBe("openai-responses");
    expect(zenWireProtocol("grok-4.6")).toBe("openai-responses");
    expect(zenWireProtocol("muse-spark-1.2")).toBe("openai-responses");
    expect(museSparkReasoningFamily("muse-spark-1.2")).toBe(true);
    expect(zenWireProtocol("gemini-3.7-flash")).toBe("google-generate");
    expect(zenWireProtocol("glm-5.1")).toBe("openai-completions");
  });
});

describe("shared model capabilities across provider protocols", () => {
  it("shares Claude Messages parameters between native and Copilot", () => {
    for (const provider of ["anthropic", "github-copilot", "opencode-zen"] as const) {
      expect(thinkingRequestFor(provider, "claude-opus-4.7", "minimal", "anthropic-messages"))
        .toEqual({ type: "adaptive", display: "summarized" });
      expect(adaptiveEffortFor(provider, "claude-opus-4.7", "minimal", "anthropic-messages"))
        .toBe("low");
    }
  });

  it("uses the resolved Copilot protocol rather than the provider id", () => {
    expect(thinkingRequestFor("github-copilot", "claude-opus-4.7", "high", "openai-responses"))
      .toBeUndefined();
    expect(reasoningEffortFor("github-copilot", "claude-opus-4.7", "high", "openai-responses"))
      .toBe("high");
    expect(reasoningEffortFor("github-copilot", "claude-opus-4.7", "high", "anthropic-messages"))
      .toBeUndefined();
  });

  it("keeps explicit non-reasoning Grok variants disabled across relays", () => {
    for (const provider of ["xai", "openrouter", "opencode-zen"] as const) {
      expect(supportedEffortLevels(provider, "x-ai/grok-4-fast-non-reasoning", "openai-responses"))
        .toEqual(["off"]);
      expect(reasoningEffortFor(provider, "x-ai/grok-4-fast-non-reasoning", "high", "openai-responses"))
        .toBeUndefined();
    }
  });

  it("exposes documented Grok effort, including xhigh after 4.6", () => {
    expect(supportedEffortLevels("xai", "grok-4.7", "openai-responses")).toContain("xhigh");
    expect(supportedEffortLevels("xai", "grok-4.6", "openai-responses")).toContain("xhigh");
    expect(supportedEffortLevels("openrouter", "x-ai/grok-4.7", "openai-responses")).toContain("xhigh");
    expect(reasoningEffortFor("xai", "grok-4.7", "xhigh", "openai-responses")).toBe("xhigh");
    expect(clampEffortLevel("xai", "grok-4.7", "max", "openai-responses")).toBe("xhigh");
    // Model page lists xhigh; the reasoning guide says it is treated as high.
    expect(supportedEffortLevels("xai", "grok-4.5", "openai-responses")).toContain("high");
    expect(supportedEffortLevels("xai", "grok-4.5", "openai-responses")).not.toContain("xhigh");
    expect(supportedEffortLevels("xai", "grok-4.3", "openai-responses")).toContain("off");
    expect(supportedEffortLevels("xai", "grok-4.3", "openai-responses")).toContain("xhigh");
    expect(reasoningEffortFor("xai", "grok-4.3", "off", "openai-responses")).toBe("none");
    expect(supportedEffortLevels("xai", "grok-4.20-multi-agent", "openai-responses")).toContain("xhigh");
    expect(effortControlFor("xai", "grok-4.20-0309-reasoning", "openai-responses")).toBe("provider-default");
    expect(effortControlFor("xai", "grok-5", "openai-responses")).toBe("provider-default");
    expect(supportedEffortLevels("xai", "grok-5", "openai-responses", ["low", "medium", "high", "xhigh"]))
      .toContain("xhigh");
    expect(supportedEffortLevels("anthropic", "claude-opus-9", "anthropic-messages", ["low", "high", "max"]))
      .toContain("max");
    expect(adaptiveEffortFor("anthropic", "claude-opus-9", "max", "anthropic-messages", ["low", "high", "max"]))
      .toBe("max");
  });

  it("shares Gemini effort exclusions on native and relay Google protocols", () => {
    for (const provider of ["google", "opencode-zen", "opencode-go"] as const) {
      const levels = supportedEffortLevels(provider, "gemini-3-pro", "google-generate");
      expect(levels).toContain("low");
      expect(levels).toContain("high");
      expect(levels).not.toContain("off");
    }
  });

  it("derives usesModelEffort from map rules or catalog reasoningLevels", () => {
    expect(usesModelEffort("openai", "gpt-5.6-sol", "openai-responses")).toBe(true);
    expect(usesModelEffort("openai", "gpt-4o", "openai-responses")).toBe(false);
    expect(openaiResponsesReasoningFamily("gpt-5.6-sol")).toBe(true);
    expect(openaiResponsesReasoningFamily("gpt-oss-20b")).toBe(true);
    expect(openaiResponsesReasoningFamily("gpt-4o")).toBe(false);
    expect(usesModelEffort("openai", "gpt-5.6-sol", "openai-completions")).toBe(false);
    expect(usesModelEffort("xai", "grok-4.6", "openai-responses")).toBe(true);
    expect(usesModelEffort("xai", "x-ai/grok-4-fast-non-reasoning", "openai-responses")).toBe(false);
    expect(usesModelEffort("opencode-zen", "muse-spark-1.3", "openai-responses")).toBe(true);
    expect(usesModelEffort("opencode-zen", "muse-spark-1.3", "openai-completions")).toBe(false);
    expect(usesModelEffort("opencode-zen", "glm-5.2", "anthropic-messages")).toBe(false);
    expect(usesModelEffort("anthropic", "claude-haiku-4-5", "anthropic-messages")).toBe(true);
    expect(usesModelEffort("openai-codex", "gpt-5.6-sol", "openai-codex-responses", ["low"])).toBe(true);
    expect(usesModelEffort("openai-codex", "mystery", "anthropic-messages", ["low"])).toBe(false);
  });

  it("keeps OpenAI provider restrictions explicit", () => {
    expect(reasoningEffortFor("openai", "gpt-5.6-sol", "off", "openai-responses")).toBe("none");
    expect(reasoningEffortFor("github-copilot", "gpt-5.6-sol", "off", "openai-responses")).toBe("low");
    expect(reasoningEffortFor("openai-codex", "gpt-5.6-sol", "minimal", "openai-codex-responses")).toBe("low");
  });

  it("floors Muse Spark at minimal because the model rejects reasoning none", () => {
    expect(reasoningEffortFor("opencode-zen", "muse-spark-1.3-contributor", "off", "openai-responses")).toBe("minimal");
    const levels = supportedEffortLevels("opencode-zen", "muse-spark-1.3-contributor", "openai-responses");
    expect(levels).toContain("minimal");
    expect(levels).not.toContain("off");
    expect(levels).not.toContain("max");
  });

  it("hides Muse Spark max on Contributor-marker ids and clamps max to xhigh", () => {
    for (const model of [
      "muse-spark-1.3-contributor",
      "muse-spark-1.3-contributor-free",
      "muse-spark-1.2-contributor",
      "opencode-zen/muse-spark-1.3-contributor-free",
    ]) {
      expect(supportedEffortLevels("opencode-zen", model, "openai-responses")).not.toContain("max");
      expect(clampEffortLevel("opencode-zen", model, "max", "openai-responses")).toBe("xhigh");
      expect(reasoningEffortFor("opencode-zen", model, "max", "openai-responses")).toBe("xhigh");
    }
  });

  it("offers Muse Spark max on bare Standard-tier ids with the max wire value", () => {
    expect(supportedEffortLevels("opencode-zen", "muse-spark-1.3", "openai-responses")).toContain("max");
    expect(clampEffortLevel("opencode-zen", "muse-spark-1.3", "max", "openai-responses")).toBe("max");
    expect(reasoningEffortFor("opencode-zen", "muse-spark-1.3", "max", "openai-responses")).toBe("max");
  });

  it("clamps Muse Spark off to minimal on Contributor and Standard ids", () => {
    for (const model of ["muse-spark-1.3-contributor", "muse-spark-1.3"]) {
      expect(clampEffortLevel("opencode-zen", model, "off", "openai-responses")).toBe("minimal");
      expect(reasoningEffortFor("opencode-zen", model, "off", "openai-responses")).toBe("minimal");
    }
  });

  it("controls Gemini 2.5 effort on the direct provider and marks unverified routes provider-default", () => {
    expect(supportedEffortLevels("google", "gemini-2.5-flash", "openai-completions")).toContain("minimal");
    expect(supportedEffortLevels("google", "gemini-2.5-flash", "openai-completions")).toContain("high");
    expect(effortControlFor("google", "gemini-2.5-flash", "openai-completions")).toBe("explicit");
    expect(effortControlFor("openrouter", "deepseek/deepseek-r1", "openai-completions"))
      .toBe("provider-default");
    expect(supportedEffortLevels("openrouter", "deepseek/deepseek-r1", "openai-completions"))
      .toEqual(["off"]);
  });

  it("keeps relay effort scoped to Completions while Go MiniMax uses Messages", () => {
    const zenLevels = supportedEffortLevels("opencode-zen", "minimax-m2.5", "openai-completions");
    expect(zenLevels).toContain("off");
    expect(zenLevels).toContain("max");
    expect(zenLevels).not.toContain("minimal");
    expect(supportedEffortLevels("opencode-go", "minimax-m2.5", "anthropic-messages"))
      .toEqual(["off"]);
  });

  it("reports catalog reasoning support from OpenCode reasoningSupported or supportedParameters", () => {
    expect(catalogSupportsReasoning({ id: "oc1", reasoningSupported: true })).toBe(true);
    expect(catalogSupportsReasoning({ id: "oc2", reasoningSupported: false, supportedParameters: ["reasoning"] })).toBe(false);
    expect(catalogSupportsReasoning({ id: "r1", supportedParameters: ["tools", "reasoning"] })).toBe(true);
    expect(catalogSupportsReasoning({ id: "r2", supportedParameters: ["include_reasoning"] })).toBe(true);
    expect(catalogSupportsReasoning({ id: "plain", supportedParameters: ["tools", "temperature"] })).toBe(false);
    expect(catalogSupportsReasoning({ id: "silent" })).toBeNull();
    expect(catalogSupportsReasoning(undefined)).toBeNull();
  });

  it("maps OpenCode catalog reasoningLevels directly for arbitrary relay models", () => {
    expect(supportedEffortLevels("opencode-go", "hy4", "openai-completions", ["none", "high"]))
      .toEqual(["off", "high"]);
    expect(clampEffortLevel("opencode-go", "hy4", "medium", "openai-completions", ["none", "high"]))
      .toBe("high");
    expect(reasoningEffortFor("opencode-go", "hy4", "off", "openai-completions", ["none", "high"]))
      .toBe("none");

    expect(supportedEffortLevels("opencode-go", "kimi-k3", "openai-completions", ["max"]))
      .toEqual(["max"]);
    expect(clampEffortLevel("opencode-go", "kimi-k3", "low", "openai-completions", ["max"]))
      .toBe("max");
  });

  it("maps deepseek-v4.1-flash effort to low/high/max and clamps medium up to high", () => {
    for (const provider of ["opencode-go", "opencode-zen", "openrouter"] as const) {
      expect(supportedEffortLevels(provider, "deepseek-v4.1-flash", "openai-completions"))
        .toEqual(["low", "high", "max"]);
      expect(clampEffortLevel(provider, "deepseek-v4.1-flash", "medium", "openai-completions")).toBe("high");
      expect(clampEffortLevel(provider, "deepseek-v4.1-flash", "minimal", "openai-completions")).toBe("low");
      expect(clampEffortLevel(provider, "deepseek-v4.1-flash", "off", "openai-completions")).toBe("low");
      expect(reasoningEffortFor(provider, "deepseek-v4.1-flash", "medium", "openai-completions")).toBe("high");
      expect(reasoningEffortFor(provider, "deepseek-v4.1-flash", "medium", "openai-completions", undefined, false)).toBeUndefined();
      expect(effectiveEffortFor(provider, "deepseek-v4.1-flash", "medium", "openai-completions", undefined, false)).toBe("provider-default");
      expect(effectiveEffortFor(provider, "deepseek-v4.1-flash", "medium", "openai-completions", undefined, true)).toBe("high");
    }
    expect(reasoningEffortFor("opencode-go", "hy4", "medium", "openai-completions", ["none", "high"], false)).toBeUndefined();
    expect(effectiveEffortFor("opencode-go", "hy4", "medium", "openai-completions", ["none", "high"], false)).toBe("provider-default");
    expect(reasoningEffortFor("opencode-go", "kimi-k3", "medium", "openai-completions", ["max"], false)).toBeUndefined();
    expect(effectiveEffortFor("openai-codex", "gpt-5.6-sol", "medium", "openai-codex-responses", undefined, false)).toBe("medium");
  });

  it("downshifts implicit reasoning effort after verification without overriding explicit effort or turning off reasoning", () => {
    expect(postVerificationEffort("opencode-go", "deepseek-v4.1-flash", "medium", "openai-completions", undefined, false)).toBe("low");
    expect(postVerificationEffort("openai-codex", "gpt-5.6-sol", "medium", "openai-codex-responses", undefined, false)).toBe("low");
    expect(postVerificationEffort("anthropic", "claude-sonnet-4-6", "medium", "anthropic-messages", undefined, false)).toBe("low");
    expect(postVerificationEffort("opencode-go", "deepseek-v4.1-flash", "medium", "openai-completions", undefined, true)).toBe("medium");
    expect(postVerificationEffort("opencode-go", "hy4", "medium", "openai-completions", ["none", "high"], false)).toBe("medium");
    expect(postVerificationEffort("opencode-go", "kimi-k3", "medium", "openai-completions", ["max"], false)).toBe("medium");
  });

  it("resolves unified reasoning effort across live catalogs, documented families, and models.dev fallback", () => {
    // Layer 1: live catalog explicit reasoningLevels take precedence over everything.
    expect(resolveReasoningLevels({
      provider: "openrouter",
      model: "meta/muse-ember-1.1:free",
      protocol: "openai-responses",
      catalogEntry: { id: "meta/muse-ember-1.1:free", reasoningLevels: ["low", "max"], supportedParameters: ["reasoning"] },
      sharedCatalogReasoning: true,
    })).toEqual(["low", "max"]);

    // Layer 2: documented families return undefined so EFFORT_MAP_RULES governs their exact wire map.
    for (const [provider, model, protocol] of [
      ["xai", "grok-4.7", "openai-responses"],
      ["openrouter", "z-ai/glm-5.2", "openai-responses"],
      ["openrouter", "meta/muse-spark-1.3", "openai-responses"],
      ["opencode-go", "deepseek-v4.1-flash", "openai-completions"],
      ["anthropic", "claude-opus-4-7", "anthropic-messages"],
      ["openai", "gpt-5.6-sol", "openai-responses"],
    ] as const) {
      expect(resolveReasoningLevels({
        provider,
        model,
        protocol,
        catalogEntry: { id: model, supportedParameters: ["reasoning"] },
        sharedCatalogReasoning: true,
      })).toBeUndefined();
    }
    expect(resolveReasoningLevels({
      provider: "openrouter",
      model: "x-ai/grok-4-fast-non-reasoning",
      protocol: "openai-responses",
      catalogEntry: { id: "x-ai/grok-4-fast-non-reasoning", supportedParameters: ["reasoning"] },
      sharedCatalogReasoning: true,
    })).toBeUndefined();

    // Layer 3: OpenRouter arbitrary reasoning model via supportedParameters or models.dev fallback.
    const fromLive = resolveReasoningLevels({
      provider: "openrouter",
      model: "meta/muse-ember-1.1:free",
      protocol: "openai-responses",
      catalogEntry: { id: "meta/muse-ember-1.1:free", supportedParameters: ["tools", "reasoning"] },
      sharedCatalogReasoning: false,
    });
    expect(fromLive).toEqual(["low", "medium", "high"]);
    expect(effectiveEffortFor("openrouter", "meta/muse-ember-1.1:free", "medium", "openai-responses", fromLive, false)).toBe("medium");
    expect(reasoningEffortFor("openrouter", "meta/muse-ember-1.1:free", "medium", "openai-responses", fromLive, false)).toBe("medium");
    expect(postVerificationEffort("openrouter", "meta/muse-ember-1.1:free", "medium", "openai-responses", fromLive, false)).toBe("low");
    expect(clampEffortLevel("openrouter", "meta/muse-ember-1.1:free", "off", "openai-responses", fromLive)).toBe("low");

    const fromShared = resolveReasoningLevels({
      provider: "openrouter",
      model: "meta/muse-ember-1.1:free",
      protocol: "openai-responses",
      catalogEntry: { id: "meta/muse-ember-1.1:free" },
      sharedCatalogReasoning: true,
    });
    expect(fromShared).toEqual(["low", "medium", "high"]);

    // Live catalog explicit false overrides sharedCatalogReasoning true.
    expect(resolveReasoningLevels({
      provider: "openrouter",
      model: "meta/muse-ember-1.1:free",
      protocol: "openai-responses",
      catalogEntry: { id: "meta/muse-ember-1.1:free", supportedParameters: ["tools"] },
      sharedCatalogReasoning: true,
    })).toBeUndefined();
    expect(resolveReasoningLevels({
      provider: "opencode-go",
      model: "future-reasoner",
      protocol: "openai-completions",
      catalogEntry: { id: "future-reasoner", reasoningSupported: false },
      sharedCatalogReasoning: true,
    })).toBeUndefined();

    // OpenCode Go / Zen unified levels apply only to wire effort protocols.
    for (const provider of ["opencode-go", "opencode-zen"] as const) {
      expect(resolveReasoningLevels({
        provider,
        model: "future-reasoner",
        protocol: "openai-completions",
        catalogEntry: { id: "future-reasoner", reasoningSupported: true },
      })).toEqual(["low", "medium", "high"]);
      expect(resolveReasoningLevels({
        provider,
        model: "future-reasoner",
        protocol: "openai-responses",
        catalogEntry: { id: "future-reasoner", reasoningSupported: true },
      })).toEqual(["low", "medium", "high"]);
      expect(resolveReasoningLevels({
        provider,
        model: "future-reasoner",
        protocol: "anthropic-messages",
        catalogEntry: { id: "future-reasoner", reasoningSupported: true },
      })).toBeUndefined();
      expect(resolveReasoningLevels({
        provider,
        model: "future-reasoner",
        protocol: "google-generate",
        catalogEntry: { id: "future-reasoner", reasoningSupported: true },
      })).toBeUndefined();
    }

    // Direct providers without unifiedReasoningLevels stay undefined for unknown models.
    for (const [provider, protocol] of [
      ["xai", "openai-responses"],
      ["openai", "openai-responses"],
      ["anthropic", "anthropic-messages"],
      ["google", "google-generate"],
      ["github-copilot", "openai-responses"],
    ] as const) {
      expect(resolveReasoningLevels({
        provider,
        model: "unknown-future-model",
        protocol,
        sharedCatalogReasoning: true,
      })).toBeUndefined();
    }
  });

  it("applies deepseek-v4.1-flash effort map on OpenRouter Responses and gates OpenRouter include_reasoning", () => {
    const levels = resolveReasoningLevels({
      provider: "openrouter",
      model: "deepseek/deepseek-v4.1-flash",
      protocol: "openai-responses",
      catalogEntry: { id: "deepseek/deepseek-v4.1-flash", supportedParameters: ["tools", "reasoning"] },
    });
    expect(levels).toBeUndefined();
    expect(supportedEffortLevels("openrouter", "deepseek/deepseek-v4.1-flash", "openai-responses", levels))
      .toEqual(["low", "high", "max"]);
    expect(effectiveEffortFor("openrouter", "deepseek/deepseek-v4.1-flash", "medium", "openai-responses", levels, false))
      .toBe("provider-default");
    expect(reasoningEffortFor("openrouter", "deepseek/deepseek-v4.1-flash", "medium", "openai-responses", levels, true))
      .toBe("high");

    expect(resolveReasoningLevels({
      provider: "openrouter",
      model: "vendor/legacy-thinker",
      protocol: "openai-responses",
      catalogEntry: { id: "vendor/legacy-thinker", supportedParameters: ["tools", "include_reasoning"] },
      sharedCatalogReasoning: true,
    })).toBeUndefined();

    expect(resolveReasoningLevels({
      provider: "openrouter",
      model: "vendor/effort-only",
      protocol: "openai-responses",
      catalogEntry: { id: "vendor/effort-only", supportedParameters: ["tools", "reasoning_effort"] },
    })).toEqual(["low", "medium", "high"]);
  });

  it("classifies reasoning effort rejections without misclassifying DeepSeek history or generic 400s", () => {
    for (const detail of [
      "Invalid value: 'medium'. reasoning.effort is not supported for this model",
      "Unsupported parameter: reasoning_effort",
      "Invalid thinking_level value",
      "Unknown parameter output_config.effort",
      "Invalid thinking_config passed",
      "Model does not support reasoning effort",
    ]) {
      expect(isReasoningEffortRejected(400, detail), detail).toBe(true);
    }

    for (const [status, detail] of [
      [400, "Missing reasoning_content field in assistant tool-call message"],
      [400, "Malformed reasoning_details block"],
      [400, "reasoning_tokens exceeded billing quota"],
      [400, "Invalid JSON in request body"],
      [429, "Unsupported reasoning_effort"],
      [500, "reasoning.effort failed"],
    ] as const) {
      expect(isReasoningEffortRejected(status, detail), `${status}:${detail}`).toBe(false);
    }
  });

  it("strips reasoning effort controls cleanly per wire protocol", () => {
    expect(stripReasoningEffortFromBody({
      model: "gpt-5.6-sol",
      reasoning: { effort: "medium", summary: "auto", context: "all_turns" },
      input: [],
    }, "openai-responses")).toEqual({
      model: "gpt-5.6-sol",
      reasoning: { context: "all_turns" },
      input: [],
    });

    expect(stripReasoningEffortFromBody({
      model: "meta/muse-ember-1.1:free",
      reasoning: { effort: "medium", summary: "auto" },
      input: [],
    }, "openai-codex-responses")).toEqual({
      model: "meta/muse-ember-1.1:free",
      input: [],
    });

    expect(stripReasoningEffortFromBody({
      model: "gemini-3.7-flash",
      reasoning_effort: "medium",
      extra_body: { google: { thinking_config: { thinking_level: "medium", include_thoughts: true } }, trace: true },
      messages: [],
    }, "openai-completions")).toEqual({
      model: "gemini-3.7-flash",
      extra_body: { trace: true },
      messages: [],
    });

    expect(stripReasoningEffortFromBody({
      model: "gemini-3.7-flash",
      extra_body: { google: { thinking_config: { thinking_level: "low" } } },
    }, "openai-completions")).toEqual({
      model: "gemini-3.7-flash",
    });

    expect(stripReasoningEffortFromBody({
      contents: [],
      generationConfig: { maxOutputTokens: 2048, thinkingConfig: { thinkingLevel: "low", includeThoughts: true } },
    }, "google-generate")).toEqual({
      contents: [],
      generationConfig: { maxOutputTokens: 2048 },
    });

    expect(stripReasoningEffortFromBody({
      model: "claude-opus-4-7",
      output_config: { effort: "medium" },
      messages: [],
    }, "anthropic-messages")).toEqual({
      model: "claude-opus-4-7",
      messages: [],
    });
  });
});
