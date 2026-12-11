import { describe, expect, it } from "vitest";
import { protocolEndpoint, providerProtocol, providerProtocolHeaders, requestHeaders } from "../../../agent-core/auth.ts";

describe("provider and protocol composition", () => {
  
  it("keeps provider-specific MiniMax routing through shared URL serialization", () => {
    expect(protocolEndpoint("https://opencode.ai/zen/go/v1", "minimax-m3", providerProtocol("opencode-go", "minimax-m3"))).toBe("https://opencode.ai/zen/go/v1/messages");
    expect(protocolEndpoint("https://opencode.ai/zen/v1", "minimax-m3", providerProtocol("opencode-zen", "minimax-m3"))).toBe("https://opencode.ai/zen/v1/chat/completions");
  });

  it("converts Zen native Gemini authentication without mutating stored headers", () => {
    const headers = requestHeaders("opencode-zen", "test-token");
    const native = providerProtocolHeaders("opencode-zen", headers, "google-generate");
    expect(native["x-goog-api-key"]).toBe("test-token");
    expect(native.authorization).toBeUndefined();
    expect(native["x-api-key"]).toBeUndefined();
    expect(headers.authorization).toBe("Bearer test-token");
    expect(protocolEndpoint("https://opencode.ai/zen/v1/", "google/gemini-3.7-flash", "google-generate", false)).toBe("https://opencode.ai/zen/v1/models/gemini-3.7-flash:generateContent");
  });

  it("prefers catalog supportedEndpoints for OpenCode Go and Zen while preserving no-catalog fallbacks", () => {
    expect(providerProtocol("opencode-go", "minimax-m3.1-flash", ["/chat/completions"])).toBe("openai-completions");
    expect(providerProtocol("opencode-go", "minimax-m3")).toBe("anthropic-messages");
    expect(providerProtocol("opencode-zen", "muse-ember-1.1-free", ["/responses"])).toBe("openai-responses");
    expect(providerProtocol("opencode-zen", "subq-savant-1.4-free", ["/responses"])).toBe("openai-responses");
    expect(providerProtocol("opencode-zen", "qwen3.8-max", ["/chat/completions"])).toBe("openai-completions");
    expect(providerProtocol("opencode-zen", "gemini-3.7-flash", ["/generateContent"])).toBe("google-generate");
    expect(providerProtocol("opencode-zen", "claude-sonnet-4-6", ["/messages"])).toBe("anthropic-messages");
  });
});
