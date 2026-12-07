import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  MAX_COMMIT_DIFF_BYTES,
  MAX_COMPLETION_STDOUT_BYTES,
  buildCommitDiffContext,
  formatGitCommitCommand,
  parseCommitMessageOutput,
  suggestCommitMessage,
  type CommitCompletionSpawn,
  type CommitDiffFile,
} from "../../../electron/commit-message.ts";

function file(
  relPath: string,
  before: string | null,
  after: string | null,
  status: CommitDiffFile["status"] = "modified",
): CommitDiffFile {
  return { relPath, before, after, status };
}

describe("buildCommitDiffContext", () => {
  it("orders files by path deterministically", () => {
    const context = buildCommitDiffContext([
      file("z.ts", "z\n", "Z\n"),
      file("a.ts", "a\n", "A\n"),
      file("m.ts", "m\n", "M\n"),
    ]);
    const positions = ["a/a.ts", "a/m.ts", "a/z.ts"].map((path) => context.indexOf(path));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((x, y) => x - y)).toEqual(positions);
  });

  it("stubs binary and oversized files instead of diffing them", () => {
    const binary = buildCommitDiffContext([file("image.bin", "a\0b", "a\0c")]);
    expect(binary).toContain("image.bin");
    expect(binary).toContain("[binary or large file]");
    expect(binary).not.toContain("@@");

    const huge = buildCommitDiffContext([file("huge.txt", "x".repeat(256 * 1024 + 1), "y\n")]);
    expect(huge).toContain("[binary or large file]");
    expect(huge).not.toContain("@@");
  });

  it("caps the context at 24 KiB of UTF-8 and marks the truncation", () => {
    const files = Array.from({ length: 40 }, (_, i) =>
      file(
        `src/file-${String(i).padStart(2, "0")}.ts`,
        Array.from({ length: 80 }, (_, line) => `const before${line} = ${i};`).join("\n"),
        Array.from({ length: 80 }, (_, line) => `const after${line} = ${i};`).join("\n"),
      ),
    );
    const context = buildCommitDiffContext(files);
    expect(Buffer.byteLength(context, "utf8")).toBeLessThanOrEqual(MAX_COMMIT_DIFF_BYTES);
    expect(context).toContain("(truncated diff)");
    expect(context).toContain("src/file-00.ts");
    expect(context).not.toContain("src/file-39.ts");
  });

  it("never splits a multi-byte character at a tight cap", () => {
    const context = buildCommitDiffContext(
      [file("emoji.ts", "const a = '🧪🧪🧪';\n", "const a = '✅✅✅';\n")],
      64,
    );
    expect(Buffer.byteLength(context, "utf8")).toBeLessThanOrEqual(64);
    expect(context).not.toContain("\uFFFD");
  });
});

describe("parseCommitMessageOutput", () => {
  it("parses a JSON reply with subject and body", () => {
    expect(parseCommitMessageOutput('{"subject":"feat: add x","body":"why it matters"}')).toEqual({
      subject: "feat: add x",
      body: "why it matters",
    });
    expect(parseCommitMessageOutput('{"subject":"fix: y"}')).toEqual({ subject: "fix: y", body: "" });
  });

  it("parses plain text, keeping paragraphs and collapsing blank runs", () => {
    expect(parseCommitMessageOutput("feat: add x\n\nwhy it matters\n\n\nmore detail\n")).toEqual({
      subject: "feat: add x",
      body: "why it matters\n\nmore detail",
    });
  });

  it("unwraps an outer markdown fence", () => {
    expect(parseCommitMessageOutput('```json\n{"subject":"chore: z"}\n```')).toEqual({
      subject: "chore: z",
      body: "",
    });
    expect(parseCommitMessageOutput("```\nfeat: plain\n\nbody\n```")).toEqual({
      subject: "feat: plain",
      body: "body",
    });
  });

  it("strips ANSI escapes and control characters", () => {
    const raw = "\x1b[31mfeat: red\x1b[0m\x1b]0;title\x07\x07\n\nbody\x01";
    expect(parseCommitMessageOutput(raw)).toEqual({ subject: "feat: red", body: "body" });
  });

  it("collapses whitespace and clamps the subject to 72 characters", () => {
    const parsed = parseCommitMessageOutput(`feat:   ${"x".repeat(100)}\n\nbody`);
    expect(parsed.subject.length).toBe(72);
    expect(parsed.subject.startsWith("feat: x")).toBe(true);
    expect(parseCommitMessageOutput("feat:\nnext line")).toEqual({ subject: "feat:", body: "next line" });
  });

  it("throws on empty output or an empty subject", () => {
    expect(() => parseCommitMessageOutput("")).toThrow(/empty/);
    expect(() => parseCommitMessageOutput(" \n\t\n")).toThrow(/empty/);
    expect(() => parseCommitMessageOutput('{"subject":"   "}')).toThrow(/subject/);
  });
});

describe("formatGitCommitCommand", () => {
  it("quotes the subject and optional body for POSIX shells", () => {
    expect(formatGitCommitCommand("feat: x")).toBe("git commit -m 'feat: x'");
    expect(formatGitCommitCommand("fix: don't")).toBe("git commit -m 'fix: don'\\''t'");
    expect(formatGitCommitCommand("feat: x", "why $(rm -rf /) `x`\nline 2")).toBe(
      "git commit -m 'feat: x' -m 'why $(rm -rf /) `x`\nline 2'",
    );
  });

  it("falls back to a chore subject and skips a blank body", () => {
    expect(formatGitCommitCommand("   ")).toBe("git commit -m 'chore: update'");
    expect(formatGitCommitCommand("feat: x", "  \n ")).toBe("git commit -m 'feat: x'");
  });
});

class FakeStdin extends EventEmitter {
  written = "";
  write(chunk: string): boolean {
    this.written += chunk;
    return true;
  }
  end(): void {
    /* no-op */
  }
}

class FakeChild extends EventEmitter implements CommitCompletionSpawn {
  readonly stdin = new FakeStdin();
  readonly stdout = new EventEmitter() as EventEmitter & CommitCompletionSpawn["stdout"];
  readonly stderr = new EventEmitter() as EventEmitter & CommitCompletionSpawn["stderr"];
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function spawnOptions() {
  return {
    coreBinary: "/tmp/agent-core.mjs",
    baseEnv: { PATH: "/usr/bin" } as Record<string, string | undefined>,
    files: [file("a.ts", "a\n", "b\n")],
  };
}

describe("suggestCommitMessage", () => {
  it("spawns --complete, sends the diff prompt, and parses stdout JSON", async () => {
    const child = new FakeChild();
    const result = suggestCommitMessage({
      ...spawnOptions(),
      model: "anthropic/claude-test",
      launch: (cmd, args, options) => {
        expect(cmd).toBe(process.execPath);
        expect(args).toEqual(["/tmp/agent-core.mjs", "--complete"]);
        expect(options.env.ELECTRON_RUN_AS_NODE).toBe("1");
        expect(options.env.TERMINA_CORE_MODEL).toBe("anthropic/claude-test");
        setImmediate(() => {
          child.stdout.emit("data", Buffer.from("noise\n"));
          child.stdout.emit("data", Buffer.from(`${JSON.stringify({ ok: true, text: '{"subject":"feat: done","body":"why"}' })}\n`));
          child.emit("close", 0, null);
        });
        return child;
      },
    });
    await expect(result).resolves.toEqual({ ok: true, subject: "feat: done", body: "why" });
    const sent = JSON.parse(child.stdin.written) as { system: string; prompt: string };
    expect(sent.system).toContain("JSON");
    expect(sent.prompt).toContain("diff --git a/a.ts b/a.ts");
    expect(sent.prompt).toContain("@@");
  });

  it("omits TERMINA_CORE_MODEL for an unqualified model", async () => {
    const child = new FakeChild();
    const result = suggestCommitMessage({
      ...spawnOptions(),
      model: "claude-test",
      launch: (_cmd, _args, options) => {
        expect(options.env.TERMINA_CORE_MODEL).toBeUndefined();
        setImmediate(() => {
          child.stdout.emit("data", Buffer.from(`${JSON.stringify({ ok: true, text: "chore: x" })}\n`));
          child.emit("close", 0, null);
        });
        return child;
      },
    });
    await expect(result).resolves.toEqual({ ok: true, subject: "chore: x", body: "" });
  });

  it("reports a nonzero exit with stderr detail", async () => {
    const child = new FakeChild();
    const result = suggestCommitMessage({
      ...spawnOptions(),
      launch: () => {
        setImmediate(() => {
          child.stderr.emit("data", Buffer.from("no provider\n"));
          child.emit("close", 1, null);
        });
        return child;
      },
    });
    await expect(result).resolves.toEqual({ ok: false, error: "no provider" });
  });

  it("extracts the clean error from JSON stderr", async () => {
    const child = new FakeChild();
    const result = suggestCommitMessage({
      ...spawnOptions(),
      launch: () => {
        setImmediate(() => {
          child.stderr.emit("data", Buffer.from('{"ok":false,"error":"no authenticated AI provider for --complete"}\n'));
          child.emit("close", 1, null);
        });
        return child;
      },
    });
    await expect(result).resolves.toEqual({
      ok: false,
      error: "no authenticated AI provider for --complete",
    });
  });

  it("fails closed and kills the child when stdout exceeds the cap", async () => {
    const child = new FakeChild();
    const result = await suggestCommitMessage({
      ...spawnOptions(),
      launch: () => {
        setImmediate(() => {
          child.stdout.emit("data", Buffer.alloc(MAX_COMPLETION_STDOUT_BYTES + 1, 0x61));
        });
        return child;
      },
    });
    expect(result).toEqual({ ok: false, error: "commit completion output exceeded limit" });
    expect(child.killed).toBe(true);
  });

  it("swallows an async stdin EPIPE instead of throwing", async () => {
    const child = new FakeChild();
    const pending = suggestCommitMessage({ ...spawnOptions(), launch: () => child });
    expect(() => child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))).not.toThrow();
    child.stdout.emit("data", Buffer.from(`${JSON.stringify({ ok: true, text: "chore: x" })}\n`));
    child.emit("close", 0, null);
    await expect(pending).resolves.toEqual({ ok: true, subject: "chore: x", body: "" });
  });

  it("reports malformed stdout JSON without throwing", async () => {
    const child = new FakeChild();
    const result = suggestCommitMessage({
      ...spawnOptions(),
      launch: () => {
        setImmediate(() => {
          child.stdout.emit("data", Buffer.from("not json\n"));
          child.emit("close", 0, null);
        });
        return child;
      },
    });
    await expect(result).resolves.toEqual({ ok: false, error: "commit completion returned no JSON result" });
  });

  it("kills the child and reports a timeout", async () => {
    const child = new FakeChild();
    const result = await suggestCommitMessage({
      ...spawnOptions(),
      timeoutMs: 10,
      launch: () => child,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/timed out/);
    expect(child.killed).toBe(true);
  });

  it("kills the child on abort", async () => {
    const child = new FakeChild();
    const controller = new AbortController();
    const pending = suggestCommitMessage({
      ...spawnOptions(),
      signal: controller.signal,
      launch: () => child,
    });
    controller.abort();
    const result = await pending;
    expect(result).toEqual({ ok: false, error: "commit message request aborted" });
    expect(child.killed).toBe(true);
  });
});
