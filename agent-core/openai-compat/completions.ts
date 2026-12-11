/**
 * Chat Completions request mappers.
 *
 * Owns tool/message mapping and the Completions request body.
 * Split from agent-core/openai-compat.ts (issue #38).
 */
import type { CompletionMessage, CompletionsOpts, KernelMessage, ToolDef } from "./types.ts";
import { gemini25Model } from "../models/families/google.ts";


/** Fail closed: never invent a tool result for an unmatched call. */
export function unmatchedToolCallError(callId: string): Error {
  return new Error(`provider protocol error: unmatched tool call: ${callId}`);
}


export function imageDataUrl(b: Record<string, unknown>): string | null {
  const source = b.source;
  if (!source || typeof source !== "object") return null;
  const src = source as { type?: unknown; media_type?: unknown; data?: unknown };
  if (src.type !== "base64" || typeof src.media_type !== "string" || typeof src.data !== "string" || !src.data) return null;
  return `data:${src.media_type};base64,${src.data}`;
}


function toCompletionsTools(tools: ToolDef[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }));
}


export function hasToolResultImages(b: Record<string, unknown>): boolean {
  return b.type === "tool_result" && Array.isArray(b.content)
    && b.content.some(part => part && typeof part === "object" && part.type === "image");
}


export function blockText(b: Record<string, unknown>): string {
  // Text-only mappers must never silently discard a tool's observation.
  if (hasToolResultImages(b)) throw new Error("provider protocol error: tool-result images are not supported by this text-only mapper");
  if (typeof b.text === "string") return b.text;
  if (typeof b.content === "string") return b.content;
  if (Array.isArray(b.content)) {
    return b.content
      .map((c) => (typeof c === "string" ? c : typeof c === "object" && c && "text" in c ? String((c as { text: unknown }).text) : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (b.content != null) return JSON.stringify(b.content);
  return "";
}


function appendReasoningText(existing: string, next: string): string {
  if (!next) return existing;
  const chunk = next.endsWith("\n") ? next : `${next}\n`;
  if (!existing) return chunk;
  return existing.endsWith("\n") ? existing + chunk : `${existing}\n${chunk}`;
}


export function completionsReasoningField(provider?: string): "reasoning_content" | undefined {
  if (provider === "opencode-go" || provider === "opencode-zen" || provider === "openrouter") {
    return "reasoning_content";
  }
  return undefined;
}


function modelLooksDeepSeek(model: string): boolean {
  return /(?:^|\/)deepseek(?:[.-]|$)/i.test(model);
}


export function toCompletionsMessages(
  system: string,
  messages: KernelMessage[],
  opts?: { reasoningField?: "reasoning_content"; requireReasoningContent?: boolean },
): CompletionMessage[] {
  const out: CompletionMessage[] = [];
  if (system) out.push({ role: "system", content: system });
  const openToolCalls: string[] = [];

  const flushOpenToolCalls = (): void => {
    const toolCallId = openToolCalls[0];
    if (toolCallId) throw unmatchedToolCallError(toolCallId);
  };

  for (const m of messages) {
    if (typeof m.content === "string") {
      flushOpenToolCalls();
      const msg: CompletionMessage = { role: m.role as CompletionMessage["role"], content: m.content };
      if (m.role === "assistant" && opts?.reasoningField === "reasoning_content" && opts.requireReasoningContent === true) {
        msg.reasoning_content = "";
      }
      out.push(msg);
      continue;
    }
    if (m.role === "assistant") {
      flushOpenToolCalls();
      let text = "";
      const reasoningParts: string[] = [];
      const toolCalls: NonNullable<CompletionMessage["tool_calls"]> = [];
      for (const b of m.content) {
        if (b.type === "thinking") {
          const thinking = typeof b.thinking === "string" ? b.thinking : "";
          if (thinking) {
            if (opts?.reasoningField === "reasoning_content") reasoningParts.push(thinking);
            else text = appendReasoningText(text, thinking);
          }
          continue;
        }
        if (b.type === "text") text += blockText(b);
        // Anthropic server tools are not OpenAI function_calls; fail closed.
        // https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools
        if (b.type === "server_tool_use") {
          throw unmatchedToolCallError(String(b.id ?? b.type));
        }
        if (b.type === "tool_use") {
          const id = String(b.id ?? "");
          if (!id) continue;
          openToolCalls.push(id);
          const signature = typeof b.thought_signature === "string" ? b.thought_signature : "";
          toolCalls.push({
            id,
            type: "function",
            function: { name: String(b.name ?? ""), arguments: JSON.stringify(b.input ?? {}) },
            ...(signature ? { extra_content: { google: { thought_signature: signature } } } : {}),
          });
        }
      }
      const reasoning = reasoningParts.join("\n");
      let msg: CompletionMessage;
      if (opts?.reasoningField === "reasoning_content" && reasoning) {
        if (toolCalls.length > 0 || text) {
          msg = {
            role: "assistant",
            content: text || (toolCalls.length ? null : ""),
            reasoning_content: reasoning,
          };
        } else {
          // Salvaged thinking-only turn after a failed stream: preserve as visible text
          // so the next user prompt can still continue from the shown plan.
          msg = { role: "assistant", content: reasoning };
        }
      } else {
        msg = { role: "assistant", content: text || (toolCalls.length ? null : "") };
        if (opts?.reasoningField === "reasoning_content" && opts.requireReasoningContent === true) {
          msg.reasoning_content = "";
        }
      }
      if (toolCalls.length) msg.tool_calls = toolCalls;
      out.push(msg);
      continue;
    }
    const texts: string[] = [];
    const parts: Array<Record<string, unknown>> = [];
    for (const b of m.content) {
      if (b.type === "tool_result") {
        const callId = String(b.tool_use_id ?? b.toolUseId ?? b.call_id ?? b.id ?? "");
        if (!callId) continue;
        const at = openToolCalls.indexOf(callId);
        if (at >= 0) openToolCalls.splice(at, 1);
        out.push({
          role: "tool",
          tool_call_id: callId,
          content: blockText(b),
        });
      } else if (b.type === "text") {
        const text = blockText(b);
        texts.push(text);
        parts.push({ type: "text", text });
      } else if (b.type === "image") {
        const url = imageDataUrl(b);
        if (url) parts.push({ type: "image_url", image_url: { url } });
      }
    }
    flushOpenToolCalls();
    if (parts.some((p) => p.type === "image_url")) {
      out.push({ role: "user", content: parts });
    } else if (texts.length) {
      out.push({ role: "user", content: texts.join("\n") });
    }
  }
  return out;
}


/** Stamp caller-selected cache fields. Route policy is decided by documentedCacheCapability before these opts are set. */
export function applyCacheOpts(body: Record<string, unknown>, opts?: CompletionsOpts): void {
  if (opts?.cacheKey) body.prompt_cache_key = opts.cacheKey;
  if (opts?.sessionId) body.session_id = opts.sessionId;
}


export function completionsBody(
  model: string,
  system: string,
  messages: KernelMessage[],
  tools: ToolDef[],
  limitKey: "max_tokens" | "max_completion_tokens" = "max_tokens",
  opts?: CompletionsOpts,
): Record<string, unknown> {
  const maxTokens = opts?.maxTokens ?? 16_384;
  const reasoningField = completionsReasoningField(opts?.provider);
  const deepseekThinkingEnabled = Boolean(
    modelLooksDeepSeek(model) && (opts?.thinkingEnabled === true || (opts?.reasoningEffort && opts.reasoningEffort !== "none")),
  );
  const requireReasoningContent = Boolean(
    reasoningField === "reasoning_content" && deepseekThinkingEnabled,
  );
  const body: Record<string, unknown> = {
    model,
    stream: true,
    stream_options: { include_usage: true },
    [limitKey]: maxTokens,
    messages: toCompletionsMessages(
      system,
      messages,
      reasoningField ? { reasoningField, requireReasoningContent } : undefined,
    ),
    tools: toCompletionsTools(tools),
  };
  applyCacheOpts(body, opts);
  if (opts?.googleThinking && opts.reasoningEffort && opts.reasoningEffort !== "none") {
    if (gemini25Model(model)) {
      // Gemini 2.5 has no thinking_level: the OpenAI-compatible endpoint maps
      // reasoning_effort to its thinking_budget server-side, and the two
      // overlap so they cannot be combined.
      // https://ai.google.dev/gemini-api/docs/openai
      body.reasoning_effort = opts.reasoningEffort;
    } else {
      body.extra_body = {
        google: {
          thinking_config: {
            thinking_level: opts.reasoningEffort,
            include_thoughts: true,
          },
        },
      };
    }
  } else if (modelLooksDeepSeek(model) && (opts?.reasoningEffort || opts?.thinkingEnabled)) {
    if (opts?.reasoningEffort === "none") {
      body.thinking = { type: "disabled" };
    } else {
      body.thinking = { type: "enabled" };
      if (opts?.reasoningEffort) body.reasoning_effort = opts.reasoningEffort;
    }
  } else if (opts?.reasoningEffort) {
    body.reasoning_effort = opts.reasoningEffort;
  }
  return body;
}
