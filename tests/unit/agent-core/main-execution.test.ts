import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("Agent Core Main Process Execution & Policy Verification", () => {
  let root: string;
  const mainUrl = new URL("../../../agent-core/main.ts", import.meta.url).href;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "agent-core-main-exec-"));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function readJsonLines(path: string) {
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }

  function sseEvent(value: any) {
    return `data: ${JSON.stringify(value)}\n\n`;
  }

  describe("Headless Approval Policy Enforcement", () => {
    async function runApprovalScenario(name: string, approve: string, command: string, shouldRun: boolean) {
      const sentinel = join(root, `${name}.txt`);
      const call = {
        type: "function_call",
        id: "item-1",
        call_id: "call-1",
        name: "bash",
        arguments: JSON.stringify({ command }),
      };
      const toolBody = [
        sseEvent({ type: "response.output_item.done", item: call }),
        sseEvent({ type: "response.completed", response: { status: "completed", output: [call], usage: {} } }),
      ].join("");
      const finalBody = [
        sseEvent({ type: "response.output_text.delta", delta: "done" }),
        sseEvent({ type: "response.completed", response: { status: "completed", output: [], usage: {} } }),
      ].join("");
      const childScript = `
        let calls = 0;
        globalThis.fetch = async (input) => {
          if (String(input) === "https://models.dev/api.json") {
            return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
          }
          calls += 1;
          return new Response(calls === 1 ? ${JSON.stringify(toolBody)} : ${JSON.stringify(finalBody)}, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        };
        process.argv = [process.execPath, new URL(${JSON.stringify(mainUrl)}).pathname, "-p", "approval probe"];
        await import(${JSON.stringify(mainUrl)});
      `;
      const child = spawn(process.execPath, ["--input-type=module", "--experimental-strip-types", "--no-warnings", "-e", childScript], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          SELT_CORE_TEST: "1",
          SELT_CORE_PROVIDER: "openai",
          SELT_CORE_MODEL: "gpt-5.6-sol",
          SELT_CORE_APPROVE: approve,
          OPENAI_API_KEY: "headless-approval-test-key",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve({ code: -1, signal: "SIGKILL" });
        }, 40_000);
        child.on("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });
      expect(exit.code).toBe(0);
      expect(existsSync(sentinel)).toBe(shouldRun);
      if (shouldRun) {
        expect(readFileSync(sentinel, "utf8")).toBe("ran");
      } else {
        expect(output).toMatch(/error: bash denied/i);
      }
    }

    it("denies safe bash in headless ask mode", async () => {
      await runApprovalScenario("ask", "ask", `printf ran > '${join(root, "ask.txt")}'`, false);
    });

    it("denies dangerous bash in headless ask mode", async () => {
      await runApprovalScenario("ask-dangerous", "ask", `sh -c "printf ran > '${join(root, "ask-dangerous.txt")}'"`, false);
    });

    it("allows execution when approve policy is all", async () => {
      await runApprovalScenario("all", "all", `printf ran > '${join(root, "all.txt")}'`, true);
    });
  });

  describe("Anthropic Streaming Tool Call Input Validation", () => {
    async function runToolScenario(name: string, { id = "call-1", toolName = "read_file", blockType = "tool_use", args, streamEvents, expectFailure = true }: any) {
      const dir = join(root, name);
      const eventsDir = join(dir, "events");
      const terminalId = `term-${name}`;
      const sessionId = `${terminalId}-session`;
      const sessionFile = join(eventsDir, sessionId, "current", "session.jsonl");
      mkdirSync(eventsDir, { recursive: true, mode: 0o700 });
      const body = (streamEvents ?? [
        { type: "message_start", message: { usage: {} } },
        { type: "content_block_start", index: 0, content_block: { type: blockType, id, name: toolName, input: {} } },
        ...(args === undefined ? [] : [{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args } }]),
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
        { type: "message_stop" },
      ]).map(sseEvent).join("");
      const finalBody = [
        sseEvent({ type: "message_start", message: { usage: {} } }),
        sseEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        sseEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }),
        sseEvent({ type: "content_block_stop", index: 0 }),
        sseEvent({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} }),
        sseEvent({ type: "message_stop" }),
      ].join("");
      const childScript = `
        let calls = 0;
        globalThis.fetch = async (input) => {
          if (String(input) === "https://models.dev/api.json") {
            return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
          }
          calls += 1;
          return new Response(calls === 1 ? ${JSON.stringify(body)} : ${JSON.stringify(finalBody)}, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        };
        process.argv = [process.execPath, new URL(${JSON.stringify(mainUrl)}).pathname, "-p", "anthropic invalid tool probe"];
        await import(${JSON.stringify(mainUrl)});
      `;
      const child = spawn(process.execPath, ["--input-type=module", "--experimental-strip-types", "--no-warnings", "-e", childScript], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          SELT_CORE_TEST: "1",
          SELT_CORE_PROVIDER: "anthropic",
          SELT_CORE_MODEL: "claude-sonnet-4-5",
          ANTHROPIC_API_KEY: "anthropic-tool-test-key",
          SELT_EVENTS_DIR: eventsDir,
          SELT_TERMINAL_ID: terminalId,
          SELT_CORE_SESSION_ID: sessionId,
          SELT_CORE_SESSION_FILE: sessionFile,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      const ackTimer = setInterval(() => {
        try {
          const requests = readJsonLines(join(eventsDir, `${terminalId}.jsonl`)).filter(
            (row: any) => row.t === "preflight_request" || row.t === "checkpoint_request",
          );
          for (const request of requests) {
            if (!request.requestId) continue;
            writeFileSync(join(eventsDir, `ack-${terminalId}-${request.requestId}.json`), JSON.stringify({ ok: true }), { mode: 0o600 });
          }
        } catch {
          /* Wait for the request. */
        }
      }, 10);
      const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve({ code: -1, signal: "SIGKILL" });
        }, 30_000);
        child.on("exit", (code, signal) => {
          clearTimeout(timer);
          clearInterval(ackTimer);
          resolve({ code, signal });
        });
      });
      expect(exit.code).toBe(0);
      const session = readJsonLines(sessionFile);
      const sidecar = readJsonLines(join(eventsDir, `${terminalId}.jsonl`));
      if (expectFailure) {
        expect(output).toMatch(/tool call|tool JSON|content block|event index/i);
        expect(session.some((row: any) => row.message?.role === "assistant")).toBe(false);
        expect(sidecar.some((row: any) => row.t === "tool")).toBe(false);
      } else {
        expect(session.some((row: any) => row.message?.role === "assistant")).toBe(true);
        expect(sidecar.some((row: any) => row.t === "tool")).toBe(true);
      }
      return { session, sidecar, output };
    }

    it("rejects non-object array arguments", async () => {
      await runToolScenario("array", { args: "[]" });
    });

    it("rejects null tool arguments", async () => {
      await runToolScenario("null", { args: "null" });
    });

    it("rejects malformed json arguments", async () => {
      await runToolScenario("malformed", { args: "{" });
    });

    it("repairs a complete client call once while preserving its path", async () => {
      const { session } = await runToolScenario("trailing-comma", { args: '{"path":"literal,}.txt",}', expectFailure: false });
      const uses = session.flatMap((row: any) => row.message?.role === "assistant" ? row.message.content : []).filter((block: any) => block.type === "tool_use");
      expect(uses).toHaveLength(1);
      expect(uses[0].input).toEqual({ path: "literal,}.txt" });
    });

    it("rejects a second syntax defect without executing a tool", async () => {
      await runToolScenario("double-comma", { args: '{"path":"literal,}.txt",,}' });
    });

    it("does not repair arguments of a server-executed tool", async () => {
      await runToolScenario("server-comma", { blockType: "server_tool_use", toolName: "web_search", args: '{"query":"x",}' });
    });

    it("rejects empty id or empty name", async () => {
      await runToolScenario("empty-id", { id: "", args: "{}" });
      await runToolScenario("empty-name", { toolName: "", args: "{}" });
    });

    it("accepts valid empty object arguments", async () => {
      await runToolScenario("valid-empty-object", { args: "{}", expectFailure: false });
    });
  });

  describe("Standalone Print Mode Trace Recording", () => {
    it("records trace-v2 attempts and settlement via SELT_TRACE_DIR without waiting on Electron preflight ack", async () => {
      const traceDir = join(root, "standalone-traces");
      mkdirSync(traceDir, { recursive: true });
      const finalBody = [
        sseEvent({ type: "response.output_text.delta", delta: "ok" }),
        sseEvent({ type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 12, output_tokens: 4 } } }),
      ].join("");
      const childScript = `
        globalThis.fetch = async (input) => {
          if (String(input) === "https://models.dev/api.json") {
            return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Response(${JSON.stringify(finalBody)}, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        };
        process.argv = [process.execPath, new URL(${JSON.stringify(mainUrl)}).pathname, "-p", "standalone trace probe"];
        await import(${JSON.stringify(mainUrl)});
      `;
      const env = { ...process.env };
      delete env.SELT_EVENTS_DIR;
      delete env.SELT_TERMINAL_ID;
      const child = spawn(process.execPath, ["--input-type=module", "--experimental-strip-types", "--no-warnings", "-e", childScript], {
        cwd: process.cwd(),
        env: {
          ...env,
          SELT_CORE_TEST: "1",
          SELT_CORE_PROVIDER: "openai",
          SELT_CORE_MODEL: "gpt-5.6-sol",
          SELT_TRACE_DIR: traceDir,
          OPENAI_API_KEY: "standalone-trace-test-key",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve({ code: -1, signal: "SIGKILL" });
        }, 12_000);
        child.on("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });
      expect(exit.code, output).toBe(0);
      expect(output).not.toContain("preflight timed out");
      const records = readdirSync(traceDir)
        .filter((name) => /^turn-\d+\.json$/.test(name))
        .map((name) => JSON.parse(readFileSync(join(traceDir, name), "utf8")));
      expect(records.some((record) => record.recordType === "attempt")).toBe(true);
      expect(records.some((record) => record.recordType === "task-settled" && record.outcome?.status === "success")).toBe(true);
    });
  });
});
