/**
 * Live model catalog for an authenticated provider.
 *
 * The provider's own list is the source. This module does not read
 * another product's models-store. Tests point GET at loopback with
 * SELT_TEST_MODELS_URL.
 */
import {
  DEFAULT_MODELS,
  isSupportedProvider,
  openaiCodexClientVersion,
  parseModelRef,
  providerProtocol,
  refreshOauth,
  resolveAuth,
  type ProviderId,
} from "./auth.ts";
import { testLoopbackOverride } from "./auth/endpoints.ts";
import { BoundedUtf8Error, readBoundedUtf8 } from "./auth/http.ts";
import { providerDefinition } from "./auth/providers/index.ts";
import { acceptedContextWindow, acceptedOutputLimit } from "./models/capabilities.ts";
import type { CatalogRow } from "./models/catalog/types.ts";
import { subsequenceSpread } from "./tui-text.ts";
import { isRecord } from "../shared/guards.ts";

export type ModelInfo = {
  id: string;
  name?: string;
  context?: number;
  supportedEndpoints?: string[];
  /** Max completion tokens, from provider-reported metadata (OpenRouter `top_provider`). */
  outputLimit?: number;
  /** Rejection ceiling when the route accepts more than its operating `context`. */
  contextCeiling?: number;
  /** Wire reasoning-level values, from provider-reported metadata (Codex `supported_reasoning_levels`, xAI `capabilities.reasoning_effort`, Anthropic `capabilities.effort`). */
  reasoningLevels?: string[];
  /** xAI alias ids that share this row's metadata. Not displayed as separate models. */
  aliases?: string[];
  /** Raw provider-reported parameter list (OpenRouter `supported_parameters`). */
  supportedParameters?: string[];
  /** Provider-reported reasoning capability when effort levels may be omitted (`capabilities.reasoning.supported`). */
  reasoningSupported?: boolean;
};

export const MODEL_LIST_CAP = 200;
/** No displayed model list exceeds this many rows; the rest get an explicit marker. */
export const MODELS_DISPLAY_CAP = MODEL_LIST_CAP;
const CATALOG_TIMEOUT_MS = 10_000;
const CATALOG_BODY_LIMIT = 1_048_576;
const CATALOG_REDIRECT_LIMIT = 3;
/** Bound follow-up work; unfinished pagination at this cap fails atomically. */
const ANTHROPIC_PAGE_CAP = 4;

const SKIP_CHAT =
  /embedding|whisper|tts|dall-e|dalle|moderation|transcribe|sora|gpt-image|image|omni-moderation|realtime|^ada$|babbage|davinci|computer-use/;

function testModelsUrl(): string | null {
  return testLoopbackOverride("SELT_TEST_MODELS_URL") ?? null;
}

export function modelsUrl(provider: ProviderId, baseUrl: string): string {
  const test = testModelsUrl();
  if (test) return test;
  const base = baseUrl.replace(/\/$/, "");
  if (provider === "anthropic") return `${base}/v1/models?limit=100`;
  if (provider === "openai-codex") {
    let path = `${base}/codex/models`;
    if (base.endsWith("/codex/responses")) path = base.replace(/\/responses$/, "/models");
    else if (base.endsWith("/codex")) path = `${base}/models`;
    const version = encodeURIComponent(openaiCodexClientVersion());
    try {
      const url = new URL(path);
      url.searchParams.set("client_version", openaiCodexClientVersion());
      return url.toString();
    } catch {
      const sep = path.includes("?") ? "&" : "?";
      return `${path}${sep}client_version=${version}`;
    }
  }
  return `${base}/models`;
}

/**
 * models.dev provider whose **pricing** applies to a route.
 *
 * Copilot and Codex are billed at OpenAI's rates, so their costs come from the
 * `openai` catalog. This mapping is about billing only — see
 * `contextCatalogProviderId` for the separate window lookup.
 */
export function catalogProviderId(provider: ProviderId): string {
  return provider === "openai-codex" || provider === "github-copilot" ? "openai" : provider;
}

/**
 * models.dev provider whose **context windows** apply to a route.
 *
 * Deliberately not `catalogProviderId`: Copilot is *billed* like OpenAI but
 * *serves* its own model list, including models OpenAI does not have (claude,
 * grok, gemini, kimi) and ids whose window differs (`gpt-5-mini` is 264k on
 * Copilot, 400k on OpenAI). Reusing the pricing mapping would leave those 18
 * models with no entry and give `gpt-5-mini` the wrong window.
 *
 * Both OpenCode relays serve one shared model list, which models.dev publishes
 * as `opencode`; neither relay endpoint reports a window itself.
 */
export function contextCatalogProviderId(provider: ProviderId): string {
  if (provider === "opencode-go" || provider === "opencode-zen") return "opencode";
  return provider;
}

/** Map key for models.dev context windows. Store and lookup must use this. */
export function contextCatalogEntryKey(provider: ProviderId, model: string): string {
  return `${contextCatalogProviderId(provider)}\0${model}`;
}

export function isChatModel(id: string, provider: ProviderId): boolean {
  const n = id.toLowerCase();
  if (!n || n.length > 200) return false;
  if (SKIP_CHAT.test(n)) return false;
  return providerDefinition(provider).catalog.acceptsId(n);
}

function stripModelsPrefix(id: string): string {
  return id.startsWith("models/") ? id.slice("models/".length) : id;
}

/** Codex `context_window` is the operating window. `max_context_window` is only
 *  a higher ceiling the backend still accepts.
 *  https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models.rs */
function codexContext(window: number | undefined, ceiling: number | undefined): { window?: number; ceiling?: number } {
  const base = window;
  const max = ceiling;
  return {
    window: base ?? max,
    ceiling: base !== undefined && max !== undefined && max > base ? max : undefined,
  };
}

function parseModelRow(value: unknown, provider: ProviderId): ModelInfo | null {
  if (!isRecord(value)) throw new Error("models: invalid response");
  const row = value;
  const raw =
    typeof row.id === "string"
      ? row.id
      : typeof row.slug === "string"
        ? row.slug
        : typeof row.name === "string"
          ? row.name
          : typeof row.model === "string"
            ? row.model
            : "";
  const id = stripModelsPrefix(raw.trim());
  if (!id) throw new Error("models: invalid response");
  const name =
    typeof row.display_name === "string"
      ? row.display_name
      : typeof row.displayName === "string"
        ? row.displayName
        : typeof row.name === "string" && row.name !== raw
          ? row.name
          : undefined;
  const policy = providerDefinition(provider).catalog;
  const capabilities = isRecord(row.capabilities) ? row.capabilities : undefined;
  const limits = isRecord(capabilities?.limits) ? capabilities.limits : undefined;
  const limit = isRecord(row.limit) ? row.limit : undefined;
  const reasoning = isRecord(capabilities?.reasoning) ? capabilities.reasoning : undefined;
  const genericContext = row.context_length ?? row.context_window ?? row.max_input_tokens ?? row.context ?? limit?.context;
  const policyRow: CatalogRow = {
    visibility: typeof row.visibility === "string" ? row.visibility : undefined,
    copilotContext: provider === "github-copilot" && genericContext == null
      ? acceptedContextWindow(limits?.max_context_window_tokens ?? limits?.max_prompt_tokens) : undefined,
    supportedEndpoints: Array.isArray(row.supported_endpoints)
      ? row.supported_endpoints.filter((endpoint): endpoint is string => typeof endpoint === "string") : undefined,
    type: typeof row.type === "string" ? row.type.trim().toLowerCase() : undefined,
    recommendedApi: typeof row.recommended_api === "string" ? row.recommended_api.trim().toLowerCase() : undefined,
  };
  if (policy.acceptsRow?.(policyRow) === false) return null;
  const codex = provider === "openai-codex"
    ? codexContext(acceptedContextWindow(row.context_window), acceptedContextWindow(row.max_context_window)) : null;
  const context = acceptedContextWindow(codex?.window ?? genericContext ?? policy.contextFallback?.(policyRow));
  const contextCeiling = codex?.ceiling;
  const supportedEndpoints = policy.supportedEndpoints?.(policyRow);
  // Doc-confirmed metadata only: OpenRouter `top_provider.max_completion_tokens`
  // and `supported_parameters` (https://openrouter.ai/docs/guides/overview/models.md);
  // Codex `supported_reasoning_levels[].effort`
  // (https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models.rs);
  // xAI `capabilities.reasoning_effort`
  // (https://docs.x.ai/developers/rest-api-reference/inference/models);
  // Anthropic `capabilities.effort`
  // (https://platform.claude.com/docs/en/api/models/list);
  // OpenCode Go/Zen `/models` (`type`, `limit`, `capabilities.reasoning`,
  // `recommended_api`, docs https://opencode.ai/docs/zen).
  const isOpenCodeRelay = provider === "opencode-go" || provider === "opencode-zen";
  const topProvider = isRecord(row.top_provider) ? row.top_provider : undefined;
  const outputLimit = acceptedOutputLimit(topProvider?.max_completion_tokens ?? limit?.output);
  const reasoningLevels = provider === "anthropic" ? anthropicEffortLevels(capabilities?.effort)
    : catalogReasoningLevels(provider === "openai-codex" ? row.supported_reasoning_levels
      : provider === "xai" ? capabilities?.reasoning_effort
      : isOpenCodeRelay ? reasoning?.effort : undefined);
  const reasoningSupported = isOpenCodeRelay && typeof reasoning?.supported === "boolean"
    ? reasoning.supported : undefined;
  const aliases = provider === "xai" ? catalogAliases(row.aliases, id) : undefined;
  const supportedParameters = Array.isArray(row.supported_parameters)
    ? row.supported_parameters.filter((param): param is string => typeof param === "string")
    : undefined;
  return {
    id,
    ...(name ? { name } : {}),
    ...(context ? { context } : {}),
    ...(contextCeiling ? { contextCeiling } : {}),
    ...(supportedEndpoints ? { supportedEndpoints } : {}),
    ...(outputLimit ? { outputLimit } : {}),
    ...(reasoningLevels?.length ? { reasoningLevels } : {}),
    ...(reasoningSupported !== undefined ? { reasoningSupported } : {}),
    ...(aliases?.length ? { aliases } : {}),
    ...(supportedParameters?.length ? { supportedParameters } : {}),
  };
}

const ANTHROPIC_EFFORT_KEYS = ["low", "medium", "high", "xhigh", "max"] as const;

function supportedFlag(value: unknown): boolean {
  return isRecord(value) && value.supported === true;
}

/** Anthropic lists each effort as `{ supported }` rather than a string array. */
function anthropicEffortLevels(value: unknown): string[] | undefined {
  if (!isRecord(value) || value.supported !== true) return undefined;
  const effort = value;
  const levels = ANTHROPIC_EFFORT_KEYS.filter((level) => supportedFlag(effort[level]));
  return levels.length > 0 ? levels : undefined;
}

function catalogReasoningLevels(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const levels = raw
    .map((preset) => {
      if (typeof preset === "string") return preset.trim().toLowerCase();
      const rec = isRecord(preset) ? preset : undefined;
      return rec && typeof rec.effort === "string" ? rec.effort.trim().toLowerCase() : "";
    })
    .filter(Boolean);
  return levels.length > 0 ? levels : undefined;
}

function catalogAliases(value: unknown, id: string): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const aliases = value
    .filter((alias): alias is string => typeof alias === "string")
    .map((alias) => alias.trim())
    .filter((alias) => alias.length > 0 && alias !== id);
  return aliases.length > 0 ? aliases : undefined;
}

/** Catalog row for an id, including an xAI alias of a canonical model. */
export function findCatalogModel(models: readonly ModelInfo[] | undefined, id: string): ModelInfo | undefined {
  if (!models) return undefined;
  const exact = models.find((entry) => entry.id === id);
  if (exact) return exact;
  return models.find((entry) => entry.aliases?.includes(id));
}

type ModelsPage = { models: ModelInfo[]; hasMore: boolean; lastId: string };

/** Decode both rows and pagination before catalog loading uses the response. */
function parseModelsPage(payload: unknown, provider: ProviderId, anthropicPagination = false): ModelsPage {
  if (!isRecord(payload)) throw new Error("models: invalid response");
  const rawList = Array.isArray(payload.data) ? payload.data : payload.models;
  if (!Array.isArray(rawList) || (anthropicPagination && (!Array.isArray(payload.data) || typeof payload.has_more !== "boolean"))) {
    throw new Error("models: invalid response");
  }
  const hasMore = anthropicPagination && payload.has_more === true;
  const lastId = typeof payload.last_id === "string" ? payload.last_id.trim() : "";
  if (hasMore && !lastId) throw new Error("models: invalid pagination");
  const cap = providerDefinition(provider).catalog.maxModels ?? MODEL_LIST_CAP;
  const seen = new Set<string>();
  const models: ModelInfo[] = [];
  for (const item of rawList) {
    const parsed = parseModelRow(item, provider);
    if (!parsed || seen.has(parsed.id) || !isChatModel(parsed.id, provider)) continue;
    seen.add(parsed.id);
    models.push(parsed);
    if (models.length >= cap) break;
  }
  return { models, hasMore, lastId };
}

export function parseModelsPayload(payload: unknown, provider: ProviderId): ModelInfo[] {
  return parseModelsPage(payload, provider).models;
}

export function pickDefaultModel(models: ModelInfo[], preferred?: string): string | null {
  if (models.length === 0 || !preferred) return null;
  const exact = models.find((m) => m.id === preferred);
  if (exact) return exact.id;
  const prefixed = models.find((m) => m.id.startsWith(`${preferred}-`));
  return prefixed?.id ?? null;
}

export function formatModelBanner(models: ModelInfo[], current: string): string {
  const names = models.slice(0, 8).map((m) => (m.id === current ? `*${m.id}` : m.id));
  const more = models.length > 8 ? ` +${models.length - 8}` : "";
  const cap = models.length >= MODEL_LIST_CAP ? " (capped)" : "";
  return `models: ${models.length}${cap} · ${names.join(", ")}${more}`;
}

export type CatalogModel = {
  provider: ProviderId;
  id: string;
  name?: string;
  /** Resolved tool support: true/false from provider metadata, null when silent. */
  supportsTools?: boolean | null;
  outputLimit?: number;
};

export function formatCatalogLines(
  models: CatalogModel[],
  currentProvider: string,
  currentModel: string,
): string {
  if (models.length === 0) return "";
  const shown = models.slice(0, MODELS_DISPLAY_CAP);
  const pw = Math.max(...shown.map((m) => m.provider.length));
  const lines = shown.map((m) => {
    const mark = m.provider === currentProvider && m.id === currentModel ? "*" : " ";
    const extra = m.name && m.name !== m.id ? `  ${m.name}` : "";
    return `${mark} ${m.provider.padEnd(pw)}  ${m.id}${extra}`;
  });
  if (models.length > shown.length) {
    lines.push(`  (+${models.length - shown.length} more — refine with /models <query>)`);
  }
  return lines.join("\n");
}

/** Case-insensitive fuzzy search; every query word must match, in any order. */
export function filterCatalogModels(models: CatalogModel[], query: string): CatalogModel[] {
  const q = query.trim().toLowerCase();
  if (!q) return models;
  const words = q.split(/\s+/);
  const ranked: Array<{ model: CatalogModel; fuzzy: number; spread: number }> = [];
  for (const model of models) {
    const text = `${model.provider}/${model.id} ${model.name ?? ""}`.toLowerCase();
    let fuzzy = 0;
    let spread = 0;
    let matches = true;
    for (const word of words) {
      if (text.includes(word)) continue;
      const span = subsequenceSpread(text, word);
      if (span === null) {
        matches = false;
        break;
      }
      fuzzy++;
      spread += span;
    }
    if (matches) ranked.push({ model, fuzzy, spread });
  }
  // Stable ties preserve the catalog's order; rank before the display cap is applied.
  ranked.sort((a, b) => a.fuzzy - b.fuzzy || a.spread - b.spread);
  return ranked.map(({ model }) => model);
}

export function parseModelSwitch(
  raw: string,
  current: ProviderId,
): { provider: ProviderId; model: string } {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const head = trimmed.slice(0, slash);
    const tail = trimmed.slice(slash + 1).trim();
    if (isSupportedProvider(head) && head !== current && current !== "openrouter") {
      return { provider: head, model: tail || DEFAULT_MODELS[head].main };
    }
  }
  return parseModelRef(trimmed, current);
}

export function catalogFetchAllowed(): boolean {
  return process.env.SELT_CORE_TEST === "1" ? testModelsUrl() !== null : true;
}

function catalogSignal(user?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
  return user ? AbortSignal.any([user, timeout]) : timeout;
}

function catalogUrl(raw: string): URL {
  const url = new URL(raw);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new Error("models URL is not HTTP(S)");
  }
  return url;
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function cancelResponse(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    /* The body may already be closed by the transport. */
  }
}

async function fetchCatalog(
  rawUrl: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<Response> {
  let url = catalogUrl(rawUrl);
  const origin = url.origin;
  for (let redirects = 0; ; redirects += 1) {
    const res = await fetch(url, { method: "GET", headers, signal, redirect: "manual" });
    if (!isRedirect(res.status)) return res;
    const location = res.headers.get("location");
    if (!location) return res;
    if (redirects >= CATALOG_REDIRECT_LIMIT) {
      await cancelResponse(res);
      throw new Error("models redirect limit exceeded");
    }
    let next: URL;
    try {
      next = catalogUrl(new URL(location, url).toString());
    } catch {
      await cancelResponse(res);
      throw new Error("models redirect is invalid");
    }
    if (next.origin !== origin) {
      await cancelResponse(res);
      throw new Error("models redirect changed origin");
    }
    await cancelResponse(res);
    url = next;
  }
}

async function readCatalogBody(res: Response, maxBytes = CATALOG_BODY_LIMIT): Promise<string> {
  try {
    return await readBoundedUtf8(res, maxBytes);
  } catch (error) {
    if (error instanceof BoundedUtf8Error) {
      throw new Error(error.kind === "too-large" ? "models response too large" : "models response is not valid UTF-8");
    }
    throw error;
  }
}

function modelsHttpError(status: number, raw: string): string {
  const detail = raw.replace(/\s+/g, " ").trim().slice(0, 200);
  return detail ? `models HTTP ${status}: ${detail}` : `models HTTP ${status}`;
}

function catalogAbortError(caller: AbortSignal | undefined, combined: AbortSignal): string | null {
  if (caller?.aborted) return "models request cancelled";
  if (combined.aborted) return "models request timed out";
  return null;
}

const CATALOG_POST_ONLY_HEADERS = new Set(["content-type", "openai-beta"]);

/** Catalog GET is not a Responses call. Drop POST-only Codex headers. */
export function catalogHeaders(authHeaders: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  for (const [key, value] of Object.entries(authHeaders)) {
    if (!value || CATALOG_POST_ONLY_HEADERS.has(key)) continue;
    headers[key] = value;
  }
  return headers;
}

export async function loadProviderModels(
  providerId: ProviderId,
  signal?: AbortSignal,
): Promise<{ ok: true; models: ModelInfo[] } | { ok: false; error: string }> {
  if (!catalogFetchAllowed()) return { ok: false, error: "catalog fetch skipped in tests" };
  const combined = catalogSignal(signal);
  let replayed = false;
  try {
    for (;;) {
      const auth = await resolveAuth(providerId, combined);
      if (!auth.ok) return { ok: false, error: catalogAbortError(signal, combined) ?? auth.error };
      const url = modelsUrl(providerId, auth.baseUrl);
      const headers = catalogHeaders(auth.headers);
      const policy = providerDefinition(providerId).catalog;
      const maxBodyBytes = policy.maxBodyBytes ?? CATALOG_BODY_LIMIT;
      const modelCap = policy.maxModels ?? MODEL_LIST_CAP;
      const res = await fetchCatalog(url, headers, combined);
      if (res.status === 401) {
        await readCatalogBody(res, maxBodyBytes);
        if (auth.kind === "oauth" && !replayed) {
          const refreshed = await refreshOauth(providerId, combined);
          if (!refreshed.ok) return { ok: false, error: catalogAbortError(signal, combined) ?? refreshed.error };
          replayed = true;
          continue;
        }
        return { ok: false, error: auth.kind === "oauth" ? "auth expired — run /login" : "invalid API key" };
      }
      const raw = await readCatalogBody(res, maxBodyBytes);
      if (!res.ok) {
        return { ok: false, error: modelsHttpError(res.status, raw) };
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        return { ok: false, error: "models: invalid JSON" };
      }
      const anthropic = providerProtocol(providerId) === "anthropic-messages";
      const { models, hasMore, lastId } = parseModelsPage(payload, providerId, anthropic);
      const needsMore = hasMore && models.length < modelCap;
      if (needsMore && testModelsUrl() === null) {
        const seen = new Set(models.map((model) => model.id));
        const more = await loadAnthropicPages(
          auth.baseUrl,
          headers,
          lastId,
          seen,
          modelCap - models.length,
          combined,
        );
        models.push(...more);
      }
      return { ok: true, models };
    }
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (signal?.aborted) return { ok: false, error: "models request cancelled" };
    if (name === "TimeoutError" || name === "AbortError" || combined.aborted) {
      return { ok: false, error: "models request timed out" };
    }
    return { ok: false, error: (err as Error).message || "models request failed" };
  }
}

async function loadAnthropicPages(
  baseUrl: string,
  headers: Record<string, string>,
  afterId: string,
  initialSeenModelIds: ReadonlySet<string>,
  remainingCapacity: number,
  signal?: AbortSignal,
): Promise<ModelInfo[]> {
  const out: ModelInfo[] = [];
  const seenModelIds = new Set(initialSeenModelIds);
  const seenCursors = new Set([afterId]);
  let cursor = afterId;
  for (let i = 0; i < ANTHROPIC_PAGE_CAP; i++) {
    const url = `${baseUrl.replace(/\/$/, "")}/v1/models?limit=100&after_id=${encodeURIComponent(cursor)}`;
    const res = await fetchCatalog(url, headers, signal);
    const raw = await readCatalogBody(res);
    if (!res.ok) throw new Error(modelsHttpError(res.status, raw));
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new Error("models: invalid JSON");
    }
    const { models, hasMore, lastId: next } = parseModelsPage(payload, "anthropic", true);
    if (hasMore && seenCursors.has(next)) throw new Error("models: invalid pagination");
    for (const model of models) {
      if (seenModelIds.has(model.id)) continue;
      seenModelIds.add(model.id);
      out.push(model);
      if (out.length >= remainingCapacity) return out;
    }
    if (!hasMore) return out;
    if (i + 1 >= ANTHROPIC_PAGE_CAP) throw new Error("models: pagination limit exceeded");
    seenCursors.add(next);
    cursor = next;
  }
  throw new Error("models: pagination limit exceeded");
}
