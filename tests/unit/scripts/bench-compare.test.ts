import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  aggregateResults,
  buildOpencodeCommand,
  buildPiCommand,
  buildSeltCommand,
  collectSeltMetrics,
  formatMarkdownReport,
  parseOpencodeJsonl,
  parsePiJsonl,
  parseTasksFile,
  runBenchmark,
  sanitizeBenchEnv,
  type TaskRunResult,
} from "../../../scripts/bench-compare.ts";

const fixtures: string[] = [];
afterEach(() => {
  while (fixtures.length > 0) rmSync(fixtures.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  fixtures.push(dir);
  return dir;
}

describe("bench-compare", () => {
  it("parses array and object task specs, resolves relative paths, and rejects bad schemas", () => {
    const root = makeTempDir("selt-bench-tasks-");
    const repoDir = join(root, "fixture-repo");
    mkdirSync(repoDir);
    mkdirSync(join(root, "patches"));
    writeFileSync(join(root, "patches", "test.patch"), "");

    const arrayFile = join(root, "tasks-array.json");
    writeFileSync(
      arrayFile,
      JSON.stringify([
        {
          id: "fix-bug_1",
          repo: "./fixture-repo",
          baseCommit: "HEAD",
          prompt: "Fix the bug",
          verify: "node test.mjs",
          verifyPatch: "./patches/test.patch",
          timeoutS: 30,
        },
      ]),
    );
    const parsedArr = parseTasksFile(arrayFile);
    expect(parsedArr).toHaveLength(1);
    expect(parsedArr[0]!.repo).toBe(resolve(repoDir));
    expect(parsedArr[0]!.verifyPatch).toBe(resolve(root, "patches", "test.patch"));
    expect(parsedArr[0]!.timeoutS).toBe(30);

    const wrappedFile = join(root, "tasks-wrapped.json");
    writeFileSync(
      wrappedFile,
      JSON.stringify({
        tasks: [{ id: "t1", repo: repoDir, baseCommit: "abc123", prompt: "Do X", verify: "true" }],
      }),
    );
    expect(parseTasksFile(wrappedFile)[0]!.id).toBe("t1");

    const dupFile = join(root, "dup.json");
    writeFileSync(
      dupFile,
      JSON.stringify([
        { id: "dup", repo: ".", baseCommit: "HEAD", prompt: "p", verify: "v" },
        { id: "dup", repo: ".", baseCommit: "HEAD", prompt: "p", verify: "v" },
      ]),
    );
    expect(() => parseTasksFile(dupFile)).toThrow(/duplicate task id/);

    const badIdFile = join(root, "bad-id.json");
    writeFileSync(
      badIdFile,
      JSON.stringify([{ id: "../escape", repo: ".", baseCommit: "HEAD", prompt: "p", verify: "v" }]),
    );
    expect(() => parseTasksFile(badIdFile)).toThrow(/must match/);

    const missingFieldFile = join(root, "missing.json");
    writeFileSync(missingFieldFile, JSON.stringify([{ id: "x", repo: ".", baseCommit: "HEAD", prompt: "p" }]));
    expect(() => parseTasksFile(missingFieldFile)).toThrow(/verify must be a non-empty string/);
  });

  it("sums multi-step OpenCode JSONL metrics and preserves missing costs as null", () => {
    const jsonl = [
      "not json noise line",
      JSON.stringify({ type: "step_start", timestamp: 1, sessionID: "ses_1", part: { type: "step-start" } }),
      JSON.stringify({ type: "tool_use", part: { type: "tool", tool: "read" } }),
      JSON.stringify({
        type: "step_finish",
        part: {
          type: "step-finish",
          reason: "tool-calls",
          cost: 0.0025,
          tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 200 } },
        },
      }),
      JSON.stringify({ type: "tool_use", part: { type: "tool", tool: "bash" } }),
      JSON.stringify({
        type: "step_finish",
        part: {
          type: "step-finish",
          reason: "stop",
          cost: 0.0015,
          tokens: { input: 300, output: 50, cache: { read: 1200, write: 0 } },
        },
      }),
    ].join("\n");

    const metrics = parseOpencodeJsonl(jsonl);
    expect(metrics).toEqual({
      turns: 2,
      toolCalls: 2,
      input: 1300,
      cacheRead: 1700,
      cacheWrite: 200,
      output: 150,
      reasoning: 20,
      costUsd: 0.004,
      editsWithoutCheck: null,
      settledFailures: null,
      nqwFailures: null,
      malformedLines: 1,
    });

    const costless = parseOpencodeJsonl(
      JSON.stringify({ type: "step_finish", part: { type: "step-finish", tokens: { input: 10, output: 2 } } }),
    );
    expect(costless.costUsd).toBeNull();
    expect(costless.cacheRead).toBeNull();
    expect(costless.input).toBe(10);
  });

  it("sanitizes host session env and builds Selt and OpenCode headless commands", () => {
    const clean = sanitizeBenchEnv({
      PATH: "/usr/bin",
      PI_SESSION_ID: "host-leak",
      SELT_EVENTS_DIR: "/host/events",
      SELT_TERMINAL_ID: "term-9",
      SELT_AUTH_PATH: "/custom/auth.json",
    });
    expect(clean.PATH).toBe("/usr/bin");
    expect(clean.PI_SESSION_ID).toBeUndefined();
    expect(clean.SELT_EVENTS_DIR).toBeUndefined();
    expect(clean.SELT_TERMINAL_ID).toBeUndefined();
    expect(clean.SELT_AUTH_PATH).toBe("/custom/auth.json");

    const seltCmd = buildSeltCommand({
      prompt: "fix bug",
      seltEntry: "/repo/dist-electron/agent-core.mjs",
      traceDir: "/tmp/traces",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      effort: "medium",
      baseEnv: { PATH: "/usr/bin", PI_SESSION_FILE: "/host/s.json", SELT_CORE_PROVIDER: "stale", SELT_EVENTS_DIR: "/host/events", SELT_TERMINAL_ID: "term-1" },
    });
    expect(seltCmd.args).toEqual(["/repo/dist-electron/agent-core.mjs", "-p", "fix bug"]);
    expect(seltCmd.env.SELT_CORE_APPROVE).toBe("all");
    expect(seltCmd.env.SELT_TRACE_DIR).toBe("/tmp/traces");
    expect(seltCmd.env.SELT_EVENTS_DIR).toBeUndefined();
    expect(seltCmd.env.SELT_TERMINAL_ID).toBeUndefined();
    expect(seltCmd.env.SELT_CORE_PROVIDER).toBe("anthropic");
    expect(seltCmd.env.SELT_CORE_MODEL).toBe("claude-sonnet-4-6");
    expect(seltCmd.env.SELT_CORE_EFFORT).toBe("medium");
    expect(seltCmd.env.PI_SESSION_FILE).toBeUndefined();

    const ocAuto = buildOpencodeCommand({
      prompt: "fix bug",
      opencodeBin: "/usr/local/bin/opencode",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      baseEnv: { PATH: "/usr/bin", SELT_EVENTS_DIR: "/host" },
    });
    expect(ocAuto.args).toEqual([
      "run",
      "--format",
      "json",
      "--archived",
      "--auto",
      "--standalone",
      "--model",
      "anthropic/claude-sonnet-4-6",
      "fix bug",
    ]);
    expect(ocAuto.env.SELT_EVENTS_DIR).toBeUndefined();

    const ocExplicit = buildOpencodeCommand({
      prompt: "fix bug",
      opencodeBin: "opencode",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      opencodeModel: "openrouter/anthropic/claude-sonnet-4-6#fast",
    });
    expect(ocExplicit.args).toContain("openrouter/anthropic/claude-sonnet-4-6#fast");

    const piCmd = buildPiCommand({
      prompt: "fix bug",
      piBin: "/home/u/.local/bin/pi",
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      effort: "medium",
      baseEnv: { PATH: "/usr/bin", PI_CODING_AGENT_DIR: "/stale", SELT_EVENTS_DIR: "/host" },
    });
    expect(piCmd.args).toEqual([
      "--mode",
      "json",
      "-p",
      "--no-session",
      "--provider",
      "opencode-go",
      "--model",
      "deepseek-v4.1-flash",
      "--thinking",
      "medium",
      "--",
      "fix bug",
    ]);
    expect(piCmd.env.PI_CODING_AGENT_DIR).toBeUndefined();
    expect(piCmd.env.SELT_EVENTS_DIR).toBeUndefined();

    const piOverride = buildPiCommand({
      prompt: "fix bug",
      piBin: "pi",
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      piModel: "openrouter/deepseek/deepseek-v4.1-flash:high",
    });
    expect(piOverride.args).toEqual([
      "--mode",
      "json",
      "-p",
      "--no-session",
      "--model",
      "openrouter/deepseek/deepseek-v4.1-flash:high",
      "--",
      "fix bug",
    ]);
  });

  it("parses Pi JSONL turn_end usage without double-counting message_end or agent_end", () => {
    const assistantMsg = {
      role: "assistant",
      content: [{ type: "toolCall", id: "t1", name: "read" }],
      usage: {
        input: 2000,
        output: 40,
        cacheRead: 500,
        cacheWrite: 100,
        reasoning: 15,
        cost: { total: 0.0021 },
      },
    };
    const jsonl = [
      JSON.stringify({ type: "message_end", message: assistantMsg }),
      JSON.stringify({ type: "turn_end", message: assistantMsg }),
      JSON.stringify({
        type: "turn_end",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "t2", name: "edit" },
            { type: "toolCall", id: "t3", name: "bash" },
          ],
          usage: {
            input: 400,
            output: 60,
            cacheRead: 2100,
            cacheWrite: 0,
            reasoning: 25,
            cost: { total: 0.0009 },
          },
        },
      }),
      JSON.stringify({ type: "agent_end", messages: [assistantMsg] }),
    ].join("\n");

    expect(parsePiJsonl(jsonl)).toEqual({
      turns: 2,
      toolCalls: 3,
      input: 2400,
      cacheRead: 2600,
      cacheWrite: 100,
      output: 100,
      reasoning: 40,
      costUsd: 0.003,
      editsWithoutCheck: null,
      settledFailures: null,
      nqwFailures: null,
      malformedLines: 0,
    });
  });

  it("aggregates Pass@1, medians, cache hit rate, and formats markdown report", () => {
    const runs: TaskRunResult[] = [
      {
        taskId: "t1",
        agent: "selt",
        run: 1,
        verified: true,
        verifyExitCode: 0,
        agentExitCode: 0,
        timedOut: false,
        durationMs: 4000,
        diff: { filesChanged: 1, insertions: 2, deletions: 1 },
        metrics: {
          turns: 3,
          toolCalls: null,
          input: 1000,
          cacheRead: 3000,
          cacheWrite: 0,
          output: 200,
          reasoning: 50,
          costUsd: 0.02,
          editsWithoutCheck: 0,
          settledFailures: 0,
          nqwFailures: 0,
          malformedLines: 0,
        },
      },
      {
        taskId: "t2",
        agent: "selt",
        run: 1,
        verified: false,
        verifyExitCode: 1,
        agentExitCode: 0,
        timedOut: false,
        durationMs: 2000,
        diff: { filesChanged: 3, insertions: 5, deletions: 0 },
        metrics: {
          turns: 1,
          toolCalls: null,
          input: 500,
          cacheRead: 500,
          cacheWrite: 0,
          output: 100,
          reasoning: 25,
          costUsd: 0.01,
          editsWithoutCheck: 1,
          settledFailures: 1,
          nqwFailures: 1,
          malformedLines: 0,
        },
      },
      {
        taskId: "t3",
        agent: "selt",
        run: 1,
        verified: false,
        verifyExitCode: 1,
        agentExitCode: 0,
        timedOut: false,
        durationMs: 3000,
        diff: { filesChanged: 0, insertions: 0, deletions: 0 },
        metrics: {
          turns: 1,
          toolCalls: null,
          input: 200,
          cacheRead: 0,
          cacheWrite: 0,
          output: 50,
          reasoning: 0,
          costUsd: 0.005,
          editsWithoutCheck: 0,
          settledFailures: 1,
          nqwFailures: 0,
          malformedLines: 0,
        },
      },
    ];

    const summary = aggregateResults(runs);
    expect(summary).toHaveLength(1);
    expect(summary[0]).toEqual({
      agent: "selt",
      totalRuns: 3,
      passedRuns: 1,
      passRate: 0.3333,
      medianDurationS: 3,
      totalTurns: 5,
      inputTokens: 1700,
      cacheReadTokens: 3500,
      cacheWriteTokens: 0,
      outputTokens: 350,
      reasoningTokens: 75,
      cacheHitRate: 0.6731,
      totalCostUsd: 0.035,
      unverifiedFailures: 1,
      avgFilesChanged: 1.33,
    });

    const md = formatMarkdownReport(summary, runs);
    expect(md).toContain("| selt | 1/3 (33.3%) | 3.00 | 5 | 1,700 | 3,500 | 67.3% | 350 | 75 | $0.0350 | 1 | 1.33 |");
    expect(md).toContain("| t1 | 1 | selt | PASS | 4.00 | 3 |");
    expect(md).toContain("| t2 | 1 | selt | FAIL (NQW) | 2.00 | 1 |");
    expect(md).toContain("| t3 | 1 | selt | FAIL (settled-fail) | 3.00 | 1 |");
  });

  it("distinguishes No Quiet Wins settlements from generic settled failures in trace directories", async () => {
    const nqwDir = makeTempDir("selt-trace-nqw-");
    writeFileSync(
      join(nqwDir, "turn-1.json"),
      JSON.stringify({
        schemaVersion: 2,
        recordType: "attempt",
        runId: "r1",
        taskId: "t1",
        attemptId: "a1",
        parentAttemptId: null,
        retryOfAttemptId: null,
        role: "main",
        provider: "openrouter",
        protocol: "openai-responses",
        route: "direct",
        model: "meta/muse-ember-1.1:free",
        taskClass: null,
        requestedEffort: null,
        effectiveEffort: null,
        status: "ok",
        retryCount: 0,
        fallbackReason: null,
        storageSeqRange: null,
        toolNames: ["edit"],
        startedAtMs: null,
        endedAtMs: null,
        ttftMs: null,
        turnMs: null,
        usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 10, reasoning: null },
        cost: { usd: null },
        cache: { requested: { mode: "default" }, effective: { mode: "default" }, missAttribution: { primary: null } },
        toolOutcomes: [{ toolName: "edit", isError: false }],
        reclaimEvidence: null,
        revisions: { count: null, kinds: [] },
        wasteTokens: null,
        wasteCause: null,
        providerError: null,
      }),
    );
    writeFileSync(
      join(nqwDir, "turn-2.json"),
      JSON.stringify({
        schemaVersion: 2,
        recordType: "task-settled",
        runId: "r1",
        taskId: "t1",
        taskClass: null,
        attemptCount: 1,
        finalAttemptId: "a1",
        attemptIds: ["a1"],
        summaryAttemptIds: [],
        outcome: { status: "failure", criteriaHash: null },
        criticalClass: "No Quiet Wins",
      }),
    );

    const genericFailDir = makeTempDir("selt-trace-429-");
    writeFileSync(
      join(genericFailDir, "turn-1.json"),
      JSON.stringify({
        schemaVersion: 2,
        recordType: "attempt",
        runId: "r2",
        taskId: "t2",
        attemptId: "a2",
        parentAttemptId: null,
        retryOfAttemptId: null,
        role: "main",
        provider: "openrouter",
        protocol: "openai-responses",
        route: "direct",
        model: "meta/muse-ember-1.1:free",
        taskClass: null,
        requestedEffort: null,
        effectiveEffort: null,
        status: "error",
        retryCount: 2,
        fallbackReason: "provider-429",
        storageSeqRange: null,
        toolNames: [],
        startedAtMs: null,
        endedAtMs: null,
        ttftMs: null,
        turnMs: null,
        usage: { input: null, cacheRead: null, cacheWrite: null, output: null, reasoning: null },
        cost: { usd: null },
        cache: { requested: { mode: "default" }, effective: { mode: "default" }, missAttribution: { primary: null } },
        toolOutcomes: [],
        reclaimEvidence: null,
        revisions: { count: null, kinds: [] },
        wasteTokens: null,
        wasteCause: "provider-429",
        providerError: "API 429",
      }),
    );
    writeFileSync(
      join(genericFailDir, "turn-2.json"),
      JSON.stringify({
        schemaVersion: 2,
        recordType: "task-settled",
        runId: "r2",
        taskId: "t2",
        taskClass: null,
        attemptCount: 1,
        finalAttemptId: "a2",
        attemptIds: ["a2"],
        summaryAttemptIds: [],
        outcome: { status: "failure", criteriaHash: null },
        criticalClass: null,
      }),
    );

    const nqwMetrics = await collectSeltMetrics(nqwDir);
    expect(nqwMetrics.settledFailures).toBe(1);
    expect(nqwMetrics.nqwFailures).toBe(1);

    const genericMetrics = await collectSeltMetrics(genericFailDir);
    expect(genericMetrics.settledFailures).toBe(1);
    expect(genericMetrics.nqwFailures).toBe(0);
  });

  it("runs end-to-end in isolated git worktrees, applies verifyPatch after diffing, and cleans up", async () => {
    const root = makeTempDir("selt-bench-e2e-");
    const repo = join(root, "repo");
    const outDir = join(root, "out");
    mkdirSync(repo);

    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    git("init", "-q");
    git("config", "user.name", "Bench");
    git("config", "user.email", "bench@example.com");
    writeFileSync(join(repo, "math.mjs"), "export function add(a, b) { return a - b; }\n");
    git("add", ".");
    git("commit", "-qm", "initial buggy math");
    const baseCommit = git("rev-parse", "HEAD").trim();

    // Hidden verify test delivered via git patch (not present while agents run)
    const patchFile = join(root, "hidden-verify.patch");
    writeFileSync(
      patchFile,
      [
        "diff --git a/hidden.test.mjs b/hidden.test.mjs",
        "new file mode 100644",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b/hidden.test.mjs",
        "@@ -0,0 +1,3 @@",
        '+import assert from "node:assert/strict";',
        '+import { add } from "./math.mjs";',
        "+assert.equal(add(2, 3), 5);",
        "",
      ].join("\n"),
    );

    // Stub Selt entry (`node <seltEntry> -p <prompt>`) that fixes math.mjs and writes valid trace-v2
    const seltStub = join(root, "selt-stub.mjs");
    const cwdRecord = join(root, "selt-cwd.txt");
    writeFileSync(
      seltStub,
      `
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
if (existsSync("hidden.test.mjs")) throw new Error("hidden test must not exist during agent turn");
if (!statSync(".git").isDirectory()) throw new Error("isolated workspace must have a standalone .git directory");
if (readFileSync(".git/config", "utf8").includes(${JSON.stringify(repo)})) throw new Error("workspace .git/config must not point back to source repo");
if (existsSync("../../hidden-verify.patch")) throw new Error("hidden verify patch must not live near workspace parents");
writeFileSync(${JSON.stringify(cwdRecord)}, process.cwd(), "utf8");
writeFileSync("math.mjs", "export function add(a, b) { return a + b; }\\n");
const traceDir = process.env.SELT_TRACE_DIR;
mkdirSync(traceDir, { recursive: true });
writeFileSync(join(traceDir, "turn-1.json"), JSON.stringify({
  schemaVersion: 2, recordType: "attempt", runId: "r1", taskId: "t1", attemptId: "a1",
  parentAttemptId: null, retryOfAttemptId: null, role: "main", provider: "anthropic", protocol: "messages",
  route: "direct", model: "claude-sonnet-4-6", taskClass: "code", requestedEffort: null, effectiveEffort: null,
  status: "ok", retryCount: null, fallbackReason: null, storageSeqRange: null, toolNames: ["edit", "bash"],
  startedAtMs: null, endedAtMs: null, ttftMs: null, turnMs: null,
  usage: { input: 400, cacheRead: 1600, cacheWrite: 100, output: 80, reasoning: null },
  cost: { usd: 0.012 }, cache: { requested: { mode: "default" }, effective: { mode: "default" }, missAttribution: { primary: null } },
  toolOutcomes: [{ toolName: "edit", isError: false }, { toolName: "bash", isError: false, exitCode: 0 }],
  reclaimEvidence: null, revisions: { count: null, kinds: [] }, wasteTokens: null, wasteCause: null, providerError: null
}));
writeFileSync(join(traceDir, "turn-2.json"), JSON.stringify({
  schemaVersion: 2, recordType: "task-settled", runId: "r1", taskId: "t1", taskClass: "code",
  attemptCount: 1, finalAttemptId: "a1", attemptIds: ["a1"], summaryAttemptIds: [],
  outcome: { status: "success", criteriaHash: null }
}));
`,
    );

    // Stub OpenCode executable that intentionally leaves the bug unfixed and emits step_finish JSONL
    const ocStub = join(root, "opencode-stub.sh");
    writeFileSync(
      ocStub,
      `#!/bin/sh
if [ -f hidden.test.mjs ]; then exit 99; fi
echo '{"type":"tool_use","part":{"type":"tool","tool":"read"}}'
echo '{"type":"step_finish","part":{"type":"step-finish","cost":0.005,"tokens":{"input":700,"output":40,"cache":{"read":700,"write":0}}}}'
`,
      { mode: 0o755 },
    );

    const tasksJson = join(root, "tasks.json");
    writeFileSync(
      tasksJson,
      JSON.stringify([
        {
          id: "add-bug",
          repo: "./repo",
          baseCommit,
          prompt: "Fix add() in math.mjs",
          verifyPatch: "./hidden-verify.patch",
          verify: `${JSON.stringify(process.execPath)} hidden.test.mjs`,
        },
      ]),
    );

    const tasks = parseTasksFile(tasksJson);
    const { runs, summary } = await runBenchmark(tasks, {
      agents: ["selt", "opencode"],
      runs: 1,
      outDir,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      seltEntry: seltStub,
      opencodeBin: ocStub,
      baseEnv: { ...process.env, PI_SESSION_ID: "should-strip" },
    });

    expect(runs).toHaveLength(2);
    const seltRun = runs.find((r) => r.agent === "selt")!;
    const ocRun = runs.find((r) => r.agent === "opencode")!;

    expect(seltRun.verified).toBe(true);
    // Agent diff stats must reflect only math.mjs (1 file), NOT hidden.test.mjs from verifyPatch
    expect(seltRun.diff.filesChanged).toBe(1);
    expect(seltRun.metrics).toMatchObject({
      turns: 1,
      input: 400,
      cacheRead: 1600,
      cacheWrite: 100,
      output: 80,
      costUsd: 0.012,
      editsWithoutCheck: 0,
    });

    expect(ocRun.verified).toBe(false);
    expect(ocRun.diff.filesChanged).toBe(0);
    expect(ocRun.metrics).toMatchObject({
      turns: 1,
      toolCalls: 1,
      input: 700,
      cacheRead: 700,
      output: 40,
      costUsd: 0.005,
    });

    expect(summary).toHaveLength(2);
    expect(existsSync(join(outDir, "results.json"))).toBe(true);
    expect(existsSync(join(outDir, "summary.md"))).toBe(true);
    expect(readFileSync(join(outDir, "summary.md"), "utf8")).toContain("1/1 (100.0%)");

    // Isolated standalone workspace must sit outside root/outDir and be cleaned up after completion
    const agentCwd = readFileSync(cwdRecord, "utf8").trim();
    expect(agentCwd.startsWith(root)).toBe(false);
    expect(agentCwd.startsWith(outDir)).toBe(false);
    expect(existsSync(agentCwd)).toBe(false);

    // Source repo retains only its main worktree
    const worktrees = git("worktree", "list", "--porcelain")
      .split("\n\n")
      .filter((block) => block.trim().length > 0);
    expect(worktrees).toHaveLength(1);
  });
});
