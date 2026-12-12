import { grokEffortLevelMap, grokHasDocumentedEffort, modelLooksGrok, nonReasoningGrok } from "./families/xai.ts";
import { openaiProviderEffortLevelMap, openaiResponsesReasoningFamily } from "./families/openai.ts";
import type { ProviderId, ProviderProtocol } from "../auth.ts";
import { providerDefinition } from "../auth/providers/index.ts";
import type { ModelInfo } from "../models.ts";
import { isRecord } from "../../shared/guards.ts";
import { gptVersion, modelLeaf, oSeriesModel } from "./families/identity.ts";
import { claudeThinkingApi, claudeEffortLevelMap, opus45ComposesEffort } from "./families/anthropic.ts";
import { gemini25Model, gemini3Model, geminiEffortLevelMap, modelLooksGemini } from "./families/google.ts";
import {
  deepseekFlashEffortLevelMap,
  deepseekFlashReasoningFamily,
  glmEffortLevelMap,
  glmReasoningFamily,
  relayCompletionsEffortLevelMap,
  relayCompletionsFamily,
} from "./families/relay.ts";
import { museSparkEffortLevelMap, museSparkReasoningFamily } from "./families/muse-spark.ts";

export const EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
export type EffortLevelMap = Partial<Record<EffortLevel, string | null>>;
type ReasoningEffort = "none" | Exclude<EffortLevel, "off">;
const FIXED_THINK_BUDGET = 16_384;
type ThinkingRequest =
  | { type: "disabled" }
  | { type: "adaptive"; display: "summarized" }
  | { type: "enabled"; budget_tokens: number };

function responsesProtocol(protocol: ProviderProtocol): boolean {
  return protocol === "openai-responses" || protocol === "openai-codex-responses";
}

function thinkingWireProtocol(protocol: ProviderProtocol): boolean {
  return protocol === "anthropic-messages" || responsesProtocol(protocol);
}

/** Relay chat/completions models with a known reasoning contract. */
function usesRelayCompletionsEffort(provider: ProviderId, model: string, protocol: ProviderProtocol): boolean {
  if (provider !== "opencode-zen" && provider !== "opencode-go") return false;
  if (protocol !== "openai-completions") return false;
  return relayCompletionsFamily(modelLeaf(model));
}

/** Anthropic thinking fields belong on Messages + a Claude model, not on the login id. */
function usesAnthropicThinking(_provider: ProviderId, model: string, protocol: ProviderProtocol): boolean {
  return protocol === "anthropic-messages" && claudeThinkingApi(model) !== "none";
}

function wireEffortProtocol(protocol: ProviderProtocol): boolean {
  return protocol === "openai-responses" || protocol === "openai-codex-responses" || protocol === "openai-completions";
}

/** Effort that this protocol actually sends. Login id is not enough. */
export function usesModelEffort(
  provider: ProviderId,
  model: string,
  protocol: ProviderProtocol,
  reasoningLevels?: readonly string[],
): boolean {
  // Catalog levels are the set the provider published. Messages uses them for
  // `output_config.effort` on a Claude thinking model; Responses/Completions
  // use `reasoning.effort`.
  if (reasoningLevels && reasoningLevels.length > 0) {
    return wireEffortProtocol(protocol) || (protocol === "anthropic-messages" && claudeThinkingApi(model) !== "none");
  }
  return EFFORT_MAP_RULES.some((rule) => rule.match(provider, model, protocol));
}

/**
 * Whether the harness controls reasoning on this route ("explicit") or the
 * provider applies its own default with no wire control ("provider-default").
 * Never presented as disabled: unknown is not off.
 */
export function effortControlFor(
  provider: ProviderId,
  model: string,
  protocol: ProviderProtocol,
  reasoningLevels?: readonly string[],
): "explicit" | "provider-default" {
  return usesModelEffort(provider, model, protocol, reasoningLevels) ? "explicit" : "provider-default";
}

/**
 * Resolve wire effort levels across catalog and family sources in precedence order:
 * 1. Explicit per-model levels reported by the live provider catalog.
 * 2. Documented family wire rules (where `undefined` lets `EFFORT_MAP_RULES` govern exact maps).
 * 3. Explicit non-reasoning model guard (returns `undefined`).
 * 4. Provider unified reasoning API (`unifiedReasoningLevels`) when live catalog or `models.dev` confirms `reasoning`.
 */
export function resolveReasoningLevels(sources: {
  provider: ProviderId;
  model: string;
  protocol: ProviderProtocol;
  catalogEntry?: ModelInfo;
  sharedCatalogReasoning?: boolean;
}): readonly string[] | undefined {
  if (sources.catalogEntry?.reasoningLevels?.length) {
    return sources.catalogEntry.reasoningLevels;
  }
  if (EFFORT_MAP_RULES.some((rule) => rule.match(sources.provider, sources.model, sources.protocol))) {
    return undefined;
  }
  if (nonReasoningGrok(sources.model)) {
    return undefined;
  }
  if (!wireEffortProtocol(sources.protocol)) {
    return undefined;
  }
  const unified = providerDefinition(sources.provider).unifiedReasoningLevels;
  if (!unified?.length) {
    return undefined;
  }
  const liveReasoning = sources.provider === "openrouter" && Array.isArray(sources.catalogEntry?.supportedParameters)
    ? (
        sources.catalogEntry.supportedParameters.includes("reasoning") ||
        sources.catalogEntry.supportedParameters.includes("reasoning_effort")
      )
    : catalogSupportsReasoning(sources.catalogEntry);
  const supportsReasoning = liveReasoning !== null
    ? liveReasoning
    : typeof sources.sharedCatalogReasoning === "boolean"
      ? sources.sharedCatalogReasoning
      : null;
  return supportsReasoning === true ? unified : undefined;
}

type EffortMapRule = {
  match: (provider: ProviderId, model: string, protocol: ProviderProtocol) => boolean;
  map: (provider: ProviderId, model: string, protocol: ProviderProtocol) => EffortLevelMap;
};

/**
 * First match wins. A new family is one row here — predicate and map live
 * in families/, next to the live-doc URLs they were verified against.
 * `usesModelEffort` is whether a rule matched, or catalog `reasoningLevels`
 * are present. Unknown routes fall through to {} (provider default).
 */
const EFFORT_MAP_RULES: readonly EffortMapRule[] = [
  {
    match: (provider, model, protocol) =>
      (gemini3Model(model) || gemini25Model(model)) && (provider === "google" || protocol === "google-generate"),
    map: (_provider, model) => geminiEffortLevelMap(model),
  },
  {
    // Relay Gemini 3 on Responses has effort with provider-default levels.
    match: (_provider, model, protocol) => gemini3Model(model) && responsesProtocol(protocol),
    map: () => ({}),
  },
  {
    match: (_provider, model, protocol) =>
      claudeThinkingApi(model) === "adaptive" && thinkingWireProtocol(protocol),
    map: (_provider, model) => claudeEffortLevelMap(model),
  },
  {
    // Minimal has no documented effort wire value, so it rides low like the
    // adaptive map; the level list itself is unchanged.
    match: (_provider, model, protocol) =>
      opus45ComposesEffort(model) && thinkingWireProtocol(protocol),
    map: () => ({ minimal: "low" }),
  },
  {
    // Budget thinking still has wire control; the level list stays default.
    match: (_provider, model, protocol) =>
      claudeThinkingApi(model) !== "none" && thinkingWireProtocol(protocol),
    map: () => ({}),
  },
  {
    match: (_provider, model, protocol) => glmReasoningFamily(model) && wireEffortProtocol(protocol),
    map: (_provider, _model, protocol) => glmEffortLevelMap(protocol),
  },
  {
    match: (provider, model, protocol) =>
      (provider === "opencode-go" || provider === "opencode-zen" || provider === "openrouter") &&
      wireEffortProtocol(protocol) &&
      deepseekFlashReasoningFamily(model),
    map: () => deepseekFlashEffortLevelMap(),
  },
  {
    match: (provider, model, protocol) => usesRelayCompletionsEffort(provider, model, protocol),
    map: () => relayCompletionsEffortLevelMap(),
  },
  {
    match: (_provider, model, protocol) =>
      responsesProtocol(protocol) && modelLooksGrok(model) && !nonReasoningGrok(model) && grokHasDocumentedEffort(model),
    map: (_provider, model) => grokEffortLevelMap(model),
  },
  {
    match: (_provider, model, protocol) =>
      responsesProtocol(protocol) && museSparkReasoningFamily(model),
    map: (_provider, model) => museSparkEffortLevelMap(model),
  },
  {
    match: (_provider, model, protocol) =>
      responsesProtocol(protocol) && openaiResponsesReasoningFamily(model),
    map: (provider, model) => openaiProviderEffortLevelMap(provider, model),
  },
];

/**
 * Codex `/models` reports `supported_reasoning_levels[].effort` as wire
 * values (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`,
 * and newer strings such as `ultra`).
 * https://developers.openai.com/api/docs/guides/reasoning
 * https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models.rs
 *
 * Unknown catalog strings are ignored rather than invented as UI levels.
 */
function effortMapFromReasoningLevels(levels: readonly string[]): EffortLevelMap {
  const allowed = new Set(levels.map((level) => level.trim().toLowerCase()).filter(Boolean));
  const map: EffortLevelMap = {};
  for (const level of EFFORT_LEVELS) {
    const wire = level === "off" ? "none" : level;
    if (!allowed.has(wire) && !allowed.has(level)) {
      map[level] = null;
    } else if (level === "xhigh" || level === "max") {
      map[level] = level;
    }
  }
  return map;
}

function effortLevelMap(
  provider: ProviderId,
  model: string,
  protocol: ProviderProtocol,
  reasoningLevels?: readonly string[],
): EffortLevelMap {
  if (reasoningLevels && reasoningLevels.length > 0) return effortMapFromReasoningLevels(reasoningLevels);
  for (const rule of EFFORT_MAP_RULES) {
    if (rule.match(provider, model, protocol)) return rule.map(provider, model, protocol);
  }
  return {};
}

export function supportedEffortLevels(
  provider: ProviderId,
  model: string,
  protocol: ProviderProtocol,
  reasoningLevels?: readonly string[],
): EffortLevel[] {
  if (!usesModelEffort(provider, model, protocol, reasoningLevels)) return ["off"];
  const map = effortLevelMap(provider, model, protocol, reasoningLevels);
  return EFFORT_LEVELS.filter((level) => {
    const mapped = map[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

export function clampEffortLevel(
  provider: ProviderId,
  model: string,
  effort: EffortLevel,
  protocol: ProviderProtocol,
  reasoningLevels?: readonly string[],
): EffortLevel {
  const available = supportedEffortLevels(provider, model, protocol, reasoningLevels);
  if (available.includes(effort)) return effort;
  const requested = EFFORT_LEVELS.indexOf(effort);
  for (let i = requested; i < EFFORT_LEVELS.length; i++) {
    if (available.includes(EFFORT_LEVELS[i]!)) return EFFORT_LEVELS[i]!;
  }
  for (let i = requested - 1; i >= 0; i--) {
    if (available.includes(EFFORT_LEVELS[i]!)) return EFFORT_LEVELS[i]!;
  }
  return "off";
}

export function thinkingEnabledFor(
  provider: ProviderId,
  model: string,
  effort: EffortLevel,
  protocol: ProviderProtocol,
  reasoningLevels?: readonly string[],
): boolean {
  return clampEffortLevel(provider, model, effort, protocol, reasoningLevels) !== "off";
}

export function reasoningEffortFor(
  provider: ProviderId,
  model: string,
  effort: EffortLevel,
  protocol: ProviderProtocol,
  reasoningLevels?: readonly string[],
  explicit = true,
): ReasoningEffort | undefined {
  if (usesAnthropicThinking(provider, model, protocol) || !usesModelEffort(provider, model, protocol, reasoningLevels)) return undefined;
  if (
    !explicit &&
    effort === "medium" &&
    !supportedEffortLevels(provider, model, protocol, reasoningLevels).includes("medium")
  ) {
    return undefined;
  }
  const actual = clampEffortLevel(provider, model, effort, protocol, reasoningLevels);
  const mapped = effortLevelMap(provider, model, protocol, reasoningLevels)[actual];
  if (typeof mapped === "string") return mapped as ReasoningEffort;
  return actual === "off" ? "none" : actual;
}

/** Reported wire/effective effort for status and traces, reflecting provider-default deferral when implicit medium is not natively offered. */
export function effectiveEffortFor(
  provider: ProviderId,
  model: string,
  effort: EffortLevel,
  protocol: ProviderProtocol,
  reasoningLevels?: readonly string[],
  explicit = true,
): EffortLevel | "provider-default" {
  if (!usesModelEffort(provider, model, protocol, reasoningLevels)) return "provider-default";
  if (
    !explicit &&
    effort === "medium" &&
    !usesAnthropicThinking(provider, model, protocol) &&
    !supportedEffortLevels(provider, model, protocol, reasoningLevels).includes("medium")
  ) {
    return "provider-default";
  }
  return clampEffortLevel(provider, model, effort, protocol, reasoningLevels);
}

/** Downshift implicit reasoning effort to low/minimal once edits have passed verification. */
export function postVerificationEffort(
  provider: ProviderId,
  model: string,
  effort: EffortLevel,
  protocol: ProviderProtocol,
  reasoningLevels?: readonly string[],
  explicit = false,
): EffortLevel {
  if (explicit || effort === "off" || effort === "minimal" || effort === "low") return effort;
  const available = supportedEffortLevels(provider, model, protocol, reasoningLevels);
  const baseline = clampEffortLevel(provider, model, effort, protocol, reasoningLevels);
  const baselineIdx = EFFORT_LEVELS.indexOf(baseline);
  const candidate = (available.includes("low") ? "low" : available.includes("minimal") ? "minimal" : null) as EffortLevel | null;
  if (candidate && EFFORT_LEVELS.indexOf(candidate) < baselineIdx) return candidate;
  return effort;
}

export function thinkingRequestFor(
  provider: ProviderId,
  model: string,
  effort: EffortLevel,
  protocol: ProviderProtocol,
  reasoningLevels?: readonly string[],
): ThinkingRequest | undefined {
  if (!usesAnthropicThinking(provider, model, protocol)) return undefined;
  const api = claudeThinkingApi(model);
  if (api === "none") return undefined;
  const actual = clampEffortLevel(provider, model, effort, protocol, reasoningLevels);
  if (api === "adaptive") {
    if (actual === "off") return { type: "disabled" };
    return { type: "adaptive", display: "summarized" };
  }
  if (actual === "off") return undefined;
  const budgets: Record<Exclude<EffortLevel, "off">, number> = {
    minimal: 1_024,
    low: 2_048,
    medium: 8_192,
    high: FIXED_THINK_BUDGET,
    xhigh: FIXED_THINK_BUDGET,
    max: FIXED_THINK_BUDGET,
  };
  return { type: "enabled", budget_tokens: budgets[actual] };
}

export function adaptiveEffortFor(
  provider: ProviderId,
  model: string,
  effort: EffortLevel,
  protocol: ProviderProtocol,
  reasoningLevels?: readonly string[],
): ReasoningEffort | undefined {
  if (!usesAnthropicThinking(provider, model, protocol)) return undefined;
  // Opus 4.5 composes output effort with budget thinking; every other
  // budget model takes depth from budget_tokens alone.
  if (claudeThinkingApi(model) !== "adaptive" && !opus45ComposesEffort(model)) return undefined;
  const actual = clampEffortLevel(provider, model, effort, protocol, reasoningLevels);
  if (actual === "off") return undefined;
  const mapped = effortLevelMap(provider, model, protocol, reasoningLevels)[actual];
  return (typeof mapped === "string" ? mapped : actual) as ReasoningEffort;
}

/** Grok rejects OpenAI encrypted-reasoning include, including on Zen and OpenRouter. */
export function includeEncryptedReasoning(provider: ProviderId, model: string): boolean {
  if (provider === "xai") return false;
  if (modelLeaf(model).startsWith("grok")) return false;
  return true;
}

/**
 * Accept a documented context window. 0/NaN/non-finite are garbage; a
 * catalog-reported 4k window is valid (relay qwen spans 4k–10M).
 */
export function acceptedContextWindow(raw: unknown): number | undefined {
  if (typeof raw !== "number" && typeof raw !== "string") return undefined;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n;
}

/** Accept a catalog-reported max-completion size. One owner for the 1k floor. */
export function acceptedOutputLimit(raw: unknown): number | undefined {
  if (typeof raw !== "number" && typeof raw !== "string") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1_000) return undefined;
  return Math.floor(n);
}

/** Catalog-reported max completion tokens, or null when the catalog is silent. */
export function catalogOutputLimit(entry: ModelInfo | undefined): number | null {
  return acceptedOutputLimit(entry?.outputLimit) ?? null;
}

/** Catalog-reported tool support, or null when the catalog is silent. */
export function catalogSupportsTools(entry: ModelInfo | undefined): boolean | null {
  if (!entry || !Array.isArray(entry.supportedParameters)) return null;
  return entry.supportedParameters.includes("tools");
}

/** Catalog-reported reasoning support, or null when the catalog is silent. */
export function catalogSupportsReasoning(entry: ModelInfo | undefined): boolean | null {
  if (!entry) return null;
  if (typeof entry.reasoningSupported === "boolean") return entry.reasoningSupported;
  if (!Array.isArray(entry.supportedParameters)) return null;
  return (
    entry.supportedParameters.includes("reasoning") ||
    entry.supportedParameters.includes("include_reasoning")
  );
}

const EXPLICIT_EFFORT_PARAM_RE =
  /\b(?:reasoning_effort|reasoning\.effort|thinking_level|thinking_config|output_config\.effort)\b/i;
const REASONING_REJECT_CONTEXT_RE =
  /\b(?:unsupported|invalid|unknown|unrecognized|not supported|not allowed|does not support|cannot|must be|expected|bad value)\b/i;
// Exclude message-history fields (reasoning_content/details) and usage counters so they never disable effort.
const REASONING_FIELD_RE = /\b(?:reasoning(?!_(?:content|details|tokens))|effort)\b/i;

/** Detect HTTP 400 responses that reject reasoning/effort request parameters for fallback retry. */
export function isReasoningEffortRejected(status: number, detail: string): boolean {
  if (status !== 400 || !detail) return false;
  if (EXPLICIT_EFFORT_PARAM_RE.test(detail)) return true;
  return REASONING_FIELD_RE.test(detail) && REASONING_REJECT_CONTEXT_RE.test(detail);
}

/** Return a shallow copy of the request body with protocol-specific reasoning/effort controls removed. */
export function stripReasoningEffortFromBody(
  body: Record<string, unknown>,
  protocol: ProviderProtocol,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...body };
  if (protocol === "openai-responses" || protocol === "openai-codex-responses") {
    if (isRecord(next.reasoning)) {
      const { effort: _effort, summary: _summary, ...rest } = next.reasoning;
      if (Object.keys(rest).length === 0) delete next.reasoning;
      else next.reasoning = rest;
    }
    return next;
  }
  if (protocol === "openai-completions") {
    delete next.reasoning_effort;
    if (isRecord(next.extra_body) && isRecord(next.extra_body.google) && "thinking_config" in next.extra_body.google) {
      const { thinking_config: _thinkingConfig, ...googleRest } = next.extra_body.google;
      const { google: _google, ...extraRest } = next.extra_body;
      const nextExtra: Record<string, unknown> = { ...extraRest };
      if (Object.keys(googleRest).length > 0) nextExtra.google = googleRest;
      if (Object.keys(nextExtra).length === 0) delete next.extra_body;
      else next.extra_body = nextExtra;
    }
    return next;
  }
  if (protocol === "google-generate") {
    if (isRecord(next.generationConfig) && "thinkingConfig" in next.generationConfig) {
      const { thinkingConfig: _thinkingConfig, ...genRest } = next.generationConfig;
      if (Object.keys(genRest).length === 0) delete next.generationConfig;
      else next.generationConfig = genRest;
    }
    return next;
  }
  if (protocol === "anthropic-messages") {
    if (isRecord(next.output_config) && "effort" in next.output_config) {
      const { effort: _effort, ...configRest } = next.output_config;
      if (Object.keys(configRest).length === 0) delete next.output_config;
      else next.output_config = configRest;
    }
    return next;
  }
  return next;
}

/**
 * Documented context windows for the OpenAI families, largest generation first.
 *
 * The openai catalog does not report these — `/v1/models` carries no context
 * field — so this table *is* the window for that route, and the same model name
 * served by a relay gets the same value.
 *
 * Sources (all fetched 2026-09-10; verified against the models.dev catalog):
 * - gpt-6-astra        1,050,000  https://developers.openai.com/api/docs/models/gpt-6-astra
 * - gpt-5.6 (sol/terra/luna), gpt-5.5*, gpt-5.4* main tiers
 *                      1,050,000  https://developers.openai.com/api/docs/models/gpt-5.6-sol
 * - gpt-5.0 - 5.3, and the 5.4 mini/nano tiers
 *                        400,000  https://developers.openai.com/api/docs/models/gpt-5
 * - o-series            200,000  https://developers.openai.com/api/docs/models/o3
 * - gpt-4o              128,000  https://developers.openai.com/api/docs/models/gpt-4o
 *
 * The generation boundary is real, not cosmetic: 5.0-5.3 are 400k while 5.4 and
 * later are 1.05M, and the mini/nano tiers stayed at 400k when their main tier
 * moved. `/models` returns no metadata to distinguish them, so these tiers are
 * named explicitly rather than approximated.
 */
function openaiContextWindow(leaf: string): number | null {
  // Dated chat aliases and the codex "spark" tier are capped at 128k even
  // though their generation is larger.
  if (leaf.endsWith("-chat-latest") || leaf === "gpt-5.3-codex-spark") return 128_000;
  // Only the documented gpt-6 id: one data point is not a generation trend, and
  // a future gpt-6 tier must not inherit the flagship's window by accident.
  if (leaf.startsWith("gpt-6-astra")) return 1_050_000;
  const version = gptVersion(leaf);
  // 5.4 through 5.9 are all documented at 1.05M, so the range generalizes.
  if (version && version.major === 5 && version.minor >= 4 && version.minor <= 9 && !/-(?:mini|nano)$/.test(leaf)) {
    return 1_050_000;
  }
  if (version && version.major === 5) return 400_000;
  if (oSeriesModel(leaf)) return 200_000;
  if (/^gpt-4o/.test(leaf)) return 128_000;
  // An undocumented id (a future generation) falls through to the floor rather
  // than inheriting a window it was never documented to have.
  return null;
}

/**
 * Conservative floor for a route whose window cannot be established.
 *
 * A relay catalog accepts any model id (`acceptsId: () => true`), so an
 * unrecognized id may be any size. The coding families these relays serve span
 * that whole range on their own — measured across the models.dev catalog, qwen
 * runs 4k-10M, deepseek 4k-1.3M, kimi 32k-1M, glm 12k-1.3M — so the family name
 * cannot pick a window either. The catalog is the only reliable source:
 * `contextWindow()` prefers a catalog-reported value and falls back here only
 * for ids the catalog did not describe.
 *
 * This is the same documented floor used for older OpenAI models:
 * https://developers.openai.com/api/docs/models/gpt-4o
 *
 * The direction matters. Over-estimating costs a failed request plus a forced
 * truncate; under-estimating only compacts a little sooner. So an unknown route
 * takes the conservative value rather than the largest one seen anywhere.
 */
const UNKNOWN_CONTEXT_FLOOR = 128_000;

export function defaultContextWindow(provider: ProviderId, model: string): number {
  const id = model.toLowerCase();
  const leaf = modelLeaf(model);
  if (id.includes("haiku")) return 200_000;
  if (provider === "xai" || leaf.startsWith("grok")) return 500_000;
  // Muse Spark's documented input window is 2^20 on OpenCode Go/Zen and Meta.
  // https://opencode.ai/docs/go/
  // https://models.dev/providers/opencode-go
  // https://openrouter.ai/meta/muse-spark-1.3-contributor
  if (museSparkReasoningFamily(model)) return 1_048_576;
  // Gemini's documented input window is 2^20, not a round 1M. Non-Gemini
  // ids on the Google provider (Gemma, image tiers) take the floor.
  if (provider === "google") return modelLooksGemini(model) ? 1_048_576 : UNKNOWN_CONTEXT_FLOOR;
  if (provider === "anthropic") return 1_000_000;
  // A named OpenAI family carries a documented window; anything else — every
  // relay id the catalog did not describe — takes the conservative floor.
  return openaiContextWindow(leaf) ?? UNKNOWN_CONTEXT_FLOOR;
}
