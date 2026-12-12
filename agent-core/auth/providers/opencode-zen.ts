import type { ProviderDefinition, ProviderProtocol } from "./types.ts";
import { openCodeHeaders } from "./shared.ts";
import { modelLooksClaude } from "../../models/families/anthropic.ts";
import { modelLooksGemini } from "../../models/families/google.ts";
import { museSparkReasoningFamily } from "../../models/families/muse-spark.ts";
import { modelLooksCodex, modelLooksOpenAI } from "../../models/families/openai.ts";
import { modelLooksQwen } from "../../models/families/relay.ts";
import { modelLooksGrok } from "../../models/families/xai.ts";
import { openCodeCatalogAcceptsRow, openCodeCatalogEndpoints } from "../../models/catalog/opencode.ts";

/** Map OpenCode `/models` advertised endpoints to kernel wire protocol when catalog metadata is loaded. */
export function openCodeEndpointProtocol(supportedEndpoints?: readonly string[]): ProviderProtocol | undefined {
  if (!supportedEndpoints || supportedEndpoints.length === 0) return undefined;
  if (supportedEndpoints.includes("/responses")) return "openai-responses";
  if (supportedEndpoints.includes("/messages") || supportedEndpoints.includes("/v1/messages")) return "anthropic-messages";
  if (supportedEndpoints.includes("/generateContent")) return "google-generate";
  if (supportedEndpoints.includes("/chat/completions")) return "openai-completions";
  return undefined;
}

/**
 * OpenCode Zen picks an existing kernel protocol from catalog `supportedEndpoints`
 * (`recommended_api`) when loaded, or falls back to the model id heuristic.
 * Claude and Qwen use Messages. GPT, Codex, Grok, and Muse Spark use Responses.
 * Gemini uses Google generateContent on /models/{id}.
 * Endpoint map: https://opencode.ai/docs/zen
 */
export function zenWireProtocol(model: string, supportedEndpoints?: readonly string[]): ProviderProtocol {
  const endpointProtocol = openCodeEndpointProtocol(supportedEndpoints);
  if (endpointProtocol) return endpointProtocol;
  if (modelLooksClaude(model) || modelLooksQwen(model)) return "anthropic-messages";
  if (modelLooksGemini(model)) return "google-generate";
  if (
    modelLooksOpenAI(model) ||
    modelLooksCodex(model) ||
    modelLooksGrok(model) ||
    museSparkReasoningFamily(model)
  ) {
    return "openai-responses";
  }
  return "openai-completions";
}

export const opencodeZen: ProviderDefinition = {
  baseUrl: "https://opencode.ai/zen/v1",
  envKeys: ["OPENCODE_API_KEY"],
  defaultModels: { main: "gpt-5.6-sol", summary: "gpt-5.6-luna" },
  loginMode: "key",
  protocol: zenWireProtocol,
  unifiedReasoningLevels: ["low", "medium", "high"],
  headers: openCodeHeaders,
  catalog: {
    acceptsId: (_n) => true,
    acceptsRow: openCodeCatalogAcceptsRow,
    supportedEndpoints: openCodeCatalogEndpoints,
  },
};
