/**
 * Responses request mappers and cache breakpoints.
 *
 * Owns input mapping, explicit breakpoints, and the Responses body.
 * Split from agent-core/openai-compat.ts (issue #38).
 */
import { applyCacheOpts, blockText, hasToolResultImages, imageDataUrl, unmatchedToolCallError } from "./completions.ts";
import { TURN_METER_PREFIX } from "../main/usage-indicators.ts";
import { supportsToolResultImages, type CompletionsOpts, type KernelMessage, type ToolDef } from "./types.ts";


export function toResponsesTools(tools: ToolDef[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.input_schema,
    strict: false,
  }));
}


const OPENAI_MAX_EXPLICIT_BREAKPOINTS = 4;


/**
 * Stamp the latest eligible message boundaries. Preserving historical markers
 * lets an append-only conversation read the longest prefix written by a prior
 * turn instead of rewriting the entire growing prompt on every request.
 */
function markLatestInputTexts(
  input: Array<Record<string, unknown>>,
  extra: Record<string, unknown>,
  limit: number,
): Array<Record<string, unknown>> {
  const next = input.slice();
  let marked = 0;
  for (let i = next.length - 1; i >= 0 && marked < limit; i--) {
    const item = next[i]!;
    for (const field of ["content", "output"] as const) {
      const partsValue = item[field];
      if (!Array.isArray(partsValue)) continue;
      for (let j = partsValue.length - 1; j >= 0; j--) {
        const part = partsValue[j] as Record<string, unknown>;
        if (!part || part.type !== "input_text" || typeof part.text !== "string") continue;
        const parts = partsValue.slice() as Array<Record<string, unknown>>;
        parts[j] = { ...part, ...extra };
        next[i] = { ...item, [field]: parts };
        marked += 1;
        break;
      }
      if (marked > 0 && next[i] !== item) break;
    }
  }
  return marked > 0 ? next : input;
}


function markPrefixThenTail(
  input: Array<Record<string, unknown>>,
  extra: Record<string, unknown>,
  limit = 1,
): Array<Record<string, unknown>> {
  if (input[input.length - 1]?.type === "function_call_output") {
    return markLatestInputTexts(input, extra, limit);
  }
  const head = input.slice(0, -1);
  const marked = markLatestInputTexts(head, extra, limit);
  // Explicit-only mode caches nothing without a breakpoint. With no earlier
  // text to mark (a session's first prompt), mark the prompt itself.
  return marked === head ? markLatestInputTexts(input, extra, limit) : [...marked, input[input.length - 1]!];
}


/** Strip prompt_cache_breakpoint and prompt_cache_options when a model rejects explicit caching. */
/**
 * Provider stop reasons that mean the turn was cut by the output limit:
 * OpenAI "length", Anthropic "max_tokens", Google "MAX_TOKENS", and the
 * Responses-route "incomplete" status (emitted as response.incomplete with
 * incomplete_details.reason="max_output_tokens"). Tool calls
 * from such a turn may carry truncated arguments that still parse.
 */
export function isTruncatedStopReason(reason: string | null | undefined): boolean {
  return reason === "length" || reason === "max_tokens" || reason === "MAX_TOKENS" || reason === "incomplete";
}


export function stripResponsesBreakpoints(body: Record<string, unknown>): Record<string, unknown> {  const next = { ...body };
  delete next.prompt_cache_options;
  if (Array.isArray(next.input)) {
    next.input = next.input.map((item) => {
      if (!item || typeof item !== "object") return item;
      const rec = item as Record<string, unknown>;
      const strip = (value: unknown): unknown => {
        if (!Array.isArray(value)) return value;
        return value.map((part) => {
          if (!part || typeof part !== "object" || !("prompt_cache_breakpoint" in part)) return part;
          const { prompt_cache_breakpoint: _, ...rest } = part as Record<string, unknown>;
          return rest;
        });
      };
      const stripped = { ...rec };
      if (Array.isArray(rec.content)) stripped.content = strip(rec.content);
      if (Array.isArray(rec.output)) stripped.output = strip(rec.output);
      return stripped;
    });
  }
  return next;
}


function toolResultOutput(block: Record<string, unknown>, provider: string): Array<Record<string, unknown>> {
  if (!hasToolResultImages(block)) return [{ type: "input_text", text: blockText(block) }];
  if (!supportsToolResultImages(provider, "openai-responses")) {
    throw new Error(`provider protocol error: tool-result images are not supported for ${provider}`);
  }
  // Responses accepts typed text/image output inside the original function call.
  // https://developers.openai.com/api/reference/resources/responses/methods/create
  return (block.content as Array<Record<string, unknown>>).map(part => {
    if (part?.type === "text" && typeof part.text === "string") return { type: "input_text", text: part.text };
    if (part?.type === "image") {
      const url = imageDataUrl(part);
      if (url) return { type: "input_image", image_url: url };
    }
    throw new Error(`provider protocol error: invalid image tool result for ${String(block.tool_use_id ?? "unknown")}`);
  });
}


export function toResponsesInput(messages: KernelMessage[], provider = "openai"): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const openCalls: string[] = [];

  const flushOpenCalls = (): void => {
    const callId = openCalls[0];
    if (callId) throw unmatchedToolCallError(callId);
  };

  for (const m of messages) {
    if (typeof m.content === "string") {
      flushOpenCalls();
      out.push({ role: m.role, content: [{ type: m.role === "assistant" ? "output_text" : "input_text", text: m.content }] });
      continue;
    }
    if (m.role === "assistant") {
      flushOpenCalls();
      let text = "";
      const flushText = (): void => {
        if (!text) return;
        out.push({ role: "assistant", content: [{ type: "output_text", text }] });
        text = "";
      };
      for (const b of m.content) {
        if (b.type === "thinking") {
          flushText();
          const id = typeof b.id === "string" ? b.id : "";
          const sig = typeof b.signature === "string" ? b.signature : "";
          if (!sig) continue;
          const thinking = typeof b.thinking === "string" ? b.thinking : "";
          const item: Record<string, unknown> = {
            type: "reasoning",
            encrypted_content: sig,
            summary: thinking ? [{ type: "summary_text", text: thinking }] : [],
          };
          if (id) item.id = id;
          out.push(item);
          continue;
        }
        if (b.type === "text") {
          text += blockText(b);
          continue;
        }
        // Anthropic server tools are not OpenAI function_calls; fail closed.
        // https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools
        if (b.type === "server_tool_use") {
          throw unmatchedToolCallError(String(b.id ?? b.type));
        }
        if (b.type === "tool_use") {
          flushText();
          const callId = String(b.id ?? "");
          if (!callId) continue;
          openCalls.push(callId);
          out.push({
            type: "function_call",
            call_id: callId,
            name: String(b.name ?? ""),
            arguments: JSON.stringify(b.input ?? {}),
          });
        }
      }
      flushText();
      continue;
    }
    const parts: Array<Record<string, unknown>> = [];
    let lastOutput: Record<string, unknown> | null = null;
    for (const b of m.content) {
      if (b.type === "tool_result") {
        const callId = String(b.tool_use_id ?? b.toolUseId ?? b.call_id ?? b.id ?? "");
        if (!callId) continue;
        const at = openCalls.indexOf(callId);
        if (at >= 0) openCalls.splice(at, 1);
        lastOutput = {
          type: "function_call_output",
          call_id: callId,
          output: toolResultOutput(b, provider),
        };
        out.push(lastOutput);
      } else if (b.type === "text") {
        const txt = blockText(b);
        if (lastOutput && txt.startsWith(TURN_METER_PREFIX) && Array.isArray(lastOutput.output)) {
          const outParts = lastOutput.output as Array<Record<string, unknown>>;
          const tail = outParts[outParts.length - 1];
          if (tail && tail.type === "input_text" && typeof tail.text === "string") {
            tail.text = `${tail.text}\n${txt}`;
          } else {
            outParts.push({ type: "input_text", text: txt });
          }
        } else {
          parts.push({ type: "input_text", text: txt });
        }
      } else if (b.type === "image") {
        const url = imageDataUrl(b);
        if (url) parts.push({ type: "input_image", image_url: url });
      }
    }
    flushOpenCalls();
    if (parts.length) {
      out.push({ role: "user", content: parts });
    }
  }
  return out;
}


export function responsesBody(
  model: string,
  system: string,
  messages: KernelMessage[],
  tools: ToolDef[],
  opts?: CompletionsOpts,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    store: false,
    stream: true,
    instructions: system || "You are a coding agent.",
    input: toResponsesInput(messages, opts?.provider),
    tools: toResponsesTools(tools),
    ...(tools.length > 0 ? { tool_choice: "auto" } : {}),
    parallel_tool_calls: true,
  };
  // Codex Responses rejects max_output_tokens on the ChatGPT backend.
  // Callers always pass maxTokens; this serializer owns the omission.
  if (opts?.maxTokens !== undefined && opts.provider !== "openai-codex") body.max_output_tokens = opts.maxTokens;
  if (opts?.includeEncryptedReasoning !== false) body.include = ["reasoning.encrypted_content"];
  applyCacheOpts(body, opts);
  if (opts?.promptCacheMode === "explicit") {
    body.prompt_cache_options = { mode: "explicit" };
  }
  const input = body.input as Array<Record<string, unknown>>;
  if (opts?.explicitCacheBreakpoint) {
    const extra = { prompt_cache_breakpoint: { mode: "explicit" as const } };
    body.input = markPrefixThenTail(input, extra, OPENAI_MAX_EXPLICIT_BREAKPOINTS);
  }
  if (opts?.reasoningEffort || opts?.reasoningContext) {
    body.reasoning = {
      ...(opts.reasoningEffort ? { effort: opts.reasoningEffort, summary: "auto" } : {}),
      ...(opts.reasoningContext ? { context: opts.reasoningContext } : {}),
    };
  }
  if (opts?.textVerbosity) body.text = { verbosity: opts.textVerbosity };
  return body;
}
