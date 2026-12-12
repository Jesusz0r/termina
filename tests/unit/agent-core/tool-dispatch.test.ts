import { describe, expect, it } from "vitest";
import { decodeToolCallArguments, TOOL_CALL_ARGUMENT_ERROR, toolExecutionWaves, toolInputError } from "../../../agent-core/tool-dispatch.ts";
import { builtinClientTools } from "../../../agent-core/main.ts";
import { SUBAGENT_TOOL_DEFS } from "../../../agent-core/subagents.ts";

const call = (name: string, input: unknown = {}) => ({ name, input });

describe("one syntactic tool-call repair", () => {
  it("repairs trailing commas in objects and arrays in one pass", () => {
    expect(decodeToolCallArguments('{"task":"review","paths":["a.ts", \n],"options":{"nested":true,},}', true)).toEqual({
      input: { task: "review", paths: ["a.ts"], options: { nested: true } },
    });
  });

  it("preserves command and path strings, including comma-like syntax and escapes", () => {
    const input = { command: 'printf "a,} b,] \\"quoted\\""', path: 'literal,}with\\backslash,"quote.txt' };
    const valid = JSON.stringify(input);
    expect(decodeToolCallArguments(valid, true)).toEqual({ input });
    expect(decodeToolCallArguments(`${valid.slice(0, -1)},}`, true)).toEqual({ input });
  });

  it("returns an already parsed object unchanged, including schema errors", () => {
    const input = Object.freeze({ task: 12, paths: Object.freeze(["literal,}.ts"]), read_only: "true" });
    const decoded = decodeToolCallArguments(input, false);
    expect("input" in decoded && decoded.input).toBe(input);
    expect(toolInputError(call("spawn_subagent", input), SUBAGENT_TOOL_DEFS)).toContain("task must be string");
    expect(decodeToolCallArguments(JSON.stringify(input), true)).toEqual({ input });
  });

  it("does not invent schema fields or coerce values after syntactic repair", () => {
    const decoded = decodeToolCallArguments('{"task":12,}', true);
    expect(decoded).toEqual({ input: { task: 12 } });
    expect("input" in decoded && toolInputError(call("spawn_subagent", decoded.input), SUBAGENT_TOOL_DEFS)).toContain("task must be string");
    expect(toolInputError(call("spawn_subagent", {}), SUBAGENT_TOOL_DEFS)).toContain("task is required");
  });

  it("stops after one attempt and rejects incomplete or non-object arguments", () => {
    for (const raw of ['{"command":"echo x",,}', '{"path":"x"', '{"path":"x}', '```json\n{"path":"x",}\n```', '{/*comment*/"path":"x",}', "[]", "null", '"{\\"path\\":\\"x\\"}"']) {
      expect(decodeToolCallArguments(raw, true), raw).toEqual({ error: TOOL_CALL_ARGUMENT_ERROR });
    }
    expect(decodeToolCallArguments('{"path":"x",}', false)).toEqual({ error: TOOL_CALL_ARGUMENT_ERROR });
  });

  it("keeps server-executed arguments strict", () => {
    expect(decodeToolCallArguments('{"query":"x",}', true, false)).toEqual({ error: TOOL_CALL_ARGUMENT_ERROR });
    expect(decodeToolCallArguments('{"query":"x"}', true, false)).toEqual({ input: { query: "x" } });
  });
});

describe("tool batch admission and ordering", () => {
  it("keeps path errors for object, array and missing required input", () => {
    expect(toolInputError(call("spawn_subagent", []), SUBAGENT_TOOL_DEFS)).toContain("spawn_subagent must be object");
    expect(toolInputError(call("spawn_subagent", { task: "review", paths: {} }), SUBAGENT_TOOL_DEFS)).toContain("spawn_subagent.paths must be array");
    expect(toolInputError(call("spawn_subagent", {}), SUBAGENT_TOOL_DEFS)).toContain("spawn_subagent.task is required");
  });

  it("validates required fields, exact types and nested arguments from the canonical schemas", () => {
    expect(toolInputError(call("spawn_subagent", {}), SUBAGENT_TOOL_DEFS)).toContain("task is required");
    expect(toolInputError(call("spawn_subagent", { task: 12 }), SUBAGENT_TOOL_DEFS)).toContain("task must be string");
    expect(toolInputError(call("spawn_subagent", { task: "review", paths: ["ok", false] }), SUBAGENT_TOOL_DEFS)).toContain("paths[1]");
    expect(toolInputError(call("spawn_subagent", { task: "review", budget: { maxTurns: 2 } }), SUBAGENT_TOOL_DEFS)).toContain("not a supported argument");
    expect(toolInputError(call("spawn_subagent", { task: "review", paths: [] }), SUBAGENT_TOOL_DEFS)).toBeNull();
    expect(toolInputError(call("spawn_subagent", { task: "review", read_only: true }), SUBAGENT_TOOL_DEFS)).toBeNull();
    expect(toolInputError(call("spawn_subagent", { task: "review", read_only: "true" }), SUBAGENT_TOOL_DEFS)).toContain("read_only must be boolean");
    // Server-defined schemas are not reinterpreted by this built-in validator.
    expect(toolInputError(call("mcp_external", { anything: true }), SUBAGENT_TOOL_DEFS)).toBeNull();
  });

  it("batches only known reads, with a bound of four, and preserves every call's order", () => {
    const calls = Array.from({ length: 10 }, (_, i) => call("read_file", { path: `${i}` }));
    const waves = toolExecutionWaves(calls);
    expect(waves.map((wave) => wave.length)).toEqual([4, 4, 2]);
    expect(waves.flat().map((entry) => entry.index)).toEqual(calls.map((_, i) => i));
  });

  it("places bash, same-file mutations, prune_context, subagents and unknown MCP actions behind barriers", () => {
    for (const action of ["bash", "prune_context", "spawn_subagent", "message_subagent", "mcp_anything"]) {
      const waves = toolExecutionWaves([call("read_file"), call("grep"), call(action), call("read_file"), call("glob")]);
      expect(waves.map((wave) => wave.map((entry) => entry.index))).toEqual([[0, 1], [2], [3, 4]]);
    }
    const pruneSchema = builtinClientTools().find((tool) => tool.name === "prune_context")!;
    expect(pruneSchema).toBeDefined();
    expect(toolInputError(call("prune_context", {}), [pruneSchema])).toBeNull();
    expect(toolInputError(call("prune_context", { keep_recent: 4 }), [pruneSchema])).toBeNull();
    expect(toolInputError(call("prune_context", { keep_recent: 0 }), [pruneSchema])).toContain("at least 1");
    expect(toolInputError(call("prune_context", { keep_recent: 21 }), [pruneSchema])).toContain("at most 20");
  });

  it("batches disjoint write_file and edit calls up to four while keeping same-file and unsafe paths sequential", () => {
    const disjoint = toolExecutionWaves([
      call("write_file", { path: "src/a.ts", content: "a" }),
      call("write_file", { path: "src/b.ts", content: "b" }),
      call("edit", { path: "src/c.ts", old_text: "1", new_text: "2" }),
      call("write_file", { path: "src/d.ts", content: "d" }),
      call("edit", { path: "src/e.ts", old_text: "1", new_text: "2" }),
    ]);
    expect(disjoint.map((wave) => wave.map((entry) => entry.index))).toEqual([[0, 1, 2, 3], [4]]);

    const colliding = toolExecutionWaves([
      call("write_file", { path: "./src/App.ts", content: "1" }),
      call("edit", { path: "src/app.ts", old_text: "1", new_text: "2" }),
      call("write_file", { path: "src/other.ts", content: "3" }),
    ]);
    expect(colliding.map((wave) => wave.map((entry) => entry.index))).toEqual([[0], [1, 2]]);

    const unsafe = toolExecutionWaves([
      call("write_file", { path: "src/a.ts", content: "a" }),
      call("write_file", { path: "../escape.ts", content: "b" }),
      call("edit", { old_text: "x", new_text: "y" }),
      call("write_file", { path: "src/c.ts", content: "c" }),
    ]);
    expect(unsafe.map((wave) => wave.map((entry) => entry.index))).toEqual([[0], [1], [2], [3]]);

    const rwBarrier = toolExecutionWaves([
      call("read_file", { path: "src/a.ts" }),
      call("write_file", { path: "src/a.ts", content: "a" }),
      call("write_file", { path: "src/b.ts", content: "b" }),
      call("read_file", { path: "src/a.ts" }),
    ]);
    expect(rwBarrier.map((wave) => wave.map((entry) => entry.index))).toEqual([[0], [1, 2], [3]]);
  });

  it("coalesces exact read arguments regardless of key ordering but not across a state change", () => {
    const read = call("read_file", { path: "x", start_line: 1 });
    const reversed = call("read_file", { start_line: 1, path: "x" });
    const entries = toolExecutionWaves([read, reversed, call("bash"), reversed]).flat();
    expect(entries[1]).toEqual({ index: 1, duplicateOf: 0, reuseResult: true });
    expect(entries[3]).toEqual({ index: 3 });
    expect(toolExecutionWaves([read])[0]![0]).toEqual({ index: 0 });
  });

  it("does not deduplicate differing tails of large arrays or deeply nested input", () => {
    const a = Array.from({ length: 300 }, () => 0);
    const b = [...a]; b[299] = 1;
    expect(toolExecutionWaves([call("fetch", { a }), call("fetch", { a: b })]).flat()).toEqual([{ index: 0 }, { index: 1 }]);
    let deep: unknown = "x";
    for (let i = 0; i < 100; i++) deep = { deep };
    expect(toolExecutionWaves([call("fetch", deep), call("fetch", deep)]).flat()).toEqual([{ index: 0 }, { index: 1 }]);
  });

  it("refuses adjacent duplicate actions without suppressing later intentional re-runs", () => {
    const action = call("bash", { command: "printf x >> count" });
    const entries = toolExecutionWaves([action, action, action, call("read_file"), action]).flat();
    expect(entries.slice(1, 3)).toEqual([
      { index: 1, duplicateOf: 0, reuseResult: false },
      { index: 2, duplicateOf: 0, reuseResult: false },
    ]);
    expect(entries[4]).toEqual({ index: 4 });
  });

  it("validates single-vs-batch edit arguments at tool admission", () => {
    const editSchema = builtinClientTools().find((tool) => tool.name === "edit")!;
    expect(editSchema).toBeDefined();
    expect(toolInputError(call("edit", { path: "a.ts", old_text: "a", new_text: "b" }), [editSchema])).toBeNull();
    expect(toolInputError(call("edit", { path: "a.ts", edits: [{ old_text: "a", new_text: "b" }] }), [editSchema])).toBeNull();
    expect(toolInputError(call("edit", { path: "a.ts", old_text: "a" }), [editSchema])).toContain("invalid tool arguments");
    expect(toolInputError(call("edit", { path: "a.ts", new_text: "b" }), [editSchema])).toContain("invalid tool arguments");
    expect(
      toolInputError(call("edit", { path: "a.ts", old_text: "a", edits: [{ old_text: "a", new_text: "b" }] }), [editSchema]),
    ).toContain("invalid tool arguments");
  });
});
