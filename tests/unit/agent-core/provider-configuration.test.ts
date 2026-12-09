import { describe, expect, it } from "vitest";
import { requestHeaders } from "../../../agent-core/auth.ts";
import { responsesBody } from "../../../agent-core/openai-compat.ts";

describe("provider configuration audit regressions", () => {
  it("does not request tool selection for a tool-free xAI summary", () => {
    const body = responsesBody("grok-4.6", "Summarize", [{ role: "user", content: "OK" }], [], {
      provider: "xai", includeEncryptedReasoning: false,
    });
    expect(body).not.toHaveProperty("tool_choice");
  });

  it("keeps automatic selection when tools exist", () => {
    const body = responsesBody("grok-4.6", "sys", [], [{ name: "read_file", description: "Read", input_schema: { type: "object", properties: {} } }]);
    expect(body.tool_choice).toBe("auto");
  });

  
  
  
  it("keeps OpenRouter stateless and Google bearer authentication", () => {
    expect(responsesBody("openai/gpt-5.6-sol", "sys", [], [], { provider: "openrouter" }).store).toBe(false);
    expect(requestHeaders("google", "fixture-key").authorization).toBe("Bearer fixture-key");
    expect(requestHeaders("anthropic", "fixture-key")["anthropic-version"]).toBe("2023-06-01");
  });

  
  });
