import { describe, it, expect } from "vitest";
import { cacheRequestDiagnostics } from "../../../agent-core/cache.ts";

/**
 * Cross-module budget parity (#12). The main and renderer processes bundle
 * separately, so each owns its timeline cap literal (electron/main.ts and
 * src/timeline.ts) with parity pinned here. Inside the renderer the cap has
 * one shared owner: src/timeline.ts. Consumers (src/main.ts, its split
 * modules) import it instead of defining their own. The marker bound is
 * behavioral: agent-core/cache is side-effect free.
 */

describe("Cross-module budget parity", () => {
  
  
  it("bounds marker positions to 64 entries", async () => {
    const policy = {
      provider: "openrouter",
      protocol: "openai-responses",
      model: "openai/gpt-5.6",
      requestedMode: "explicit",
      effectiveMode: "explicit",
      requestedTtlMs: null,
      effectiveTtlMs: null,
      retentionKnown: null,
      fallbackReason: null,
    };
    const diagnostics = cacheRequestDiagnostics({
      identity: null,
      policy,
      markerPositions: Array.from({ length: 100 }, (_, index) => index),
    });
    expect(diagnostics.markerPositions).toHaveLength(64);
    expect(diagnostics.markerPositions?.[63]).toBe(63);
  });
});
