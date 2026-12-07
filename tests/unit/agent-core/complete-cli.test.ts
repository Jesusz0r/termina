import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MAX_COMPLETE_STDIN_BYTES,
  parseCompleteFlag,
  parseCompleteInput,
} from "../../../agent-core/main.ts";

const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));

function runComplete(stdin: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", "agent-core/main.ts", "--complete"],
      {
        cwd: projectRoot,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

describe("--complete parsing", () => {
  it("detects the flag anywhere in argv", () => {
    expect(parseCompleteFlag(["--complete"])).toBe(true);
    expect(parseCompleteFlag(["--experimental-strip-types", "main.ts", "--complete"])).toBe(true);
    expect(parseCompleteFlag(["--print", "hello"])).toBe(false);
  });

  it("accepts a prompt with an optional system", () => {
    expect(parseCompleteInput('{"prompt":"hi"}')).toEqual({ system: "", prompt: "hi" });
    expect(parseCompleteInput('{"system":"be terse","prompt":"hi"}')).toEqual({ system: "be terse", prompt: "hi" });
  });

  it("rejects bad shapes, empty prompts, and bad system values", () => {
    expect(() => parseCompleteInput("not-json")).toThrow(/JSON/);
    expect(() => parseCompleteInput("[]")).toThrow(/object/);
    expect(() => parseCompleteInput('{"prompt":"   "}')).toThrow(/prompt/);
    expect(() => parseCompleteInput('{"prompt":1}')).toThrow(/prompt/);
    expect(() => parseCompleteInput('{"prompt":"hi","system":1}')).toThrow(/system/);
  });

  it("rejects input over 128 KiB", () => {
    const raw = JSON.stringify({ prompt: "x".repeat(MAX_COMPLETE_STDIN_BYTES) });
    expect(() => parseCompleteInput(raw)).toThrow(/exceeds/);
  });
});

describe("--complete process", () => {
  it("fails malformed stdin with JSON on stderr and no TUI output on stdout", async () => {
    const result = await runComplete("not-json");
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('"ok":false');
    expect(result.stderr).toContain("not valid JSON");
  }, 60_000);
});
