import { describe, expect, it } from "vitest";

import {
  MCP_RESULT_BYTES,
  createMcpContinuation,
  normalizeMcpCallResult,
} from "../../../agent-core/mcp.ts";

describe("MCP output budget", () => {
  
  
  
  it("bounds oversized structured values before retaining their serialization", () => {
    const continuation = createMcpContinuation("server", "tool");
    const result = normalizeMcpCallResult({
      isError: true,
      structuredContent: { payload: "x".repeat(MCP_RESULT_BYTES * 4) },
      content: [{ type: "text", text: "A distinct human summary" }],
    }, continuation);

    expect(result.content).toContain("mcp structuredContent omitted: too large");
    expect(result.content).toContain("A distinct human summary");
    expect(result.truncated).toBe(true);
    expect(result.outputBytes).toBeLessThanOrEqual(MCP_RESULT_BYTES);
    expect(result.isError).toBe(true);
    expect(result.continuation).toBe(continuation);
  });
});
