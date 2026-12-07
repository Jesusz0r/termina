import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import ts from "typescript";
import { activityFor, activityView, activityKey, activityToolTarget, applyActivityEvent, emptyActivityInput, type AgentActivityInput } from "../../../electron/agent-activity.ts";
import { parseTerminalTarget } from "../../../electron/main/ipc-validate.ts";
import { projectWorkSummary, workOverview } from "../../../electron/main/work-summary.ts";
import { chooseProjectTerminal } from "../../../electron/main/project-entry.ts";
import { formatVerifyContext, invalidateVerify } from "../../../electron/main/verify-source.ts";
import type { FolderOpenedPayload, PlanTask, ProjectActivateResult, ProjectWorkSummary, VerifyInfo, WorkAttentionInspectResult, WorkOverview, WorldlineSummary } from "../../../shared/types.ts";

// Run the actual main methods with in-memory owners, without importing Electron,
// instantiating an app/provider, or reading session files from the host.
const sourceFile = ts.createSourceFile("main.ts", readFileSync(new URL("../../../electron/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const methodNames = ["workSummary", "workOverview", "inspectWorkAttention", "openAttentionTarget", "verifyReport", "projectOfTerminal", "workspaceOfTerminal", "registerIpc",
  "activateProject", "displayedWorkspace", "sendFolderOpened", "projectNavigationTerminal", "selectedTerminal", "projectIsSwitching", "beginProjectSelectionAction", "nextProjectActivationGeneration", "foldSidecarActivity", "foldActivity", "attentionSource"];
const methods = new Map<string, ts.MethodDeclaration>();
let attentionWorkReasonDecl = "";
function visit(node: ts.Node): void {
  if (ts.isMethodDeclaration(node) && methodNames.includes(node.name.getText(sourceFile))) {
    methods.set(node.name.getText(sourceFile), node);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(sourceFile) === "ATTENTION_WORK_REASON") {
    attentionWorkReasonDecl = `const ${node.getText(sourceFile)};`;
  }
  ts.forEachChild(node, visit);
}
visit(sourceFile);
if (methods.size !== methodNames.length || !attentionWorkReasonDecl) throw new Error("main work-summary orchestration is missing");
const compiled = ts.transpile(`${attentionWorkReasonDecl}
class TerminaApp {
  ${[...methods].filter(([name]) => name !== "registerIpc").map(([, node]) => node.getText(sourceFile)).join("\n")}
}\nreturn new TerminaApp();`, { target: ts.ScriptTarget.ES2022 });

interface Workspace {
  id: string;
  root: string;
  primary: boolean;
  comparisonId?: string;
  terminalIds: Set<string>;
}
interface Terminal {
  id: string;
  generation: number;
  projectId: string | null;
  workspaceId: string;
  cwd: string;
  type: "agent" | "shell";
  closed: boolean;
  busy: boolean;
  observesExternalHooks?: boolean;
  persist: boolean;
  pty: { hasExited: boolean };
  model: string | null;
  modified: Map<string, object>;
  plan: PlanTask[];
  verify: VerifyInfo;
  verifyOutput: string | null;
}
interface Project {
  id: string;
  cwd: string;
  terminalIds: Set<string>;
  workspaces: Map<string, Workspace>;
  activationGeneration: number;
  worldlines?: { recoverySummaries(): ProjectWorkSummary["candidateRecoveries"]; list(): WorldlineSummary[] };
}
interface MainHarness {
  projects: Map<string, Project>;
  runtime: Map<string, Terminal>;
  activityInputs: Map<string, AgentActivityInput>;
  dispatchRuns: Map<string, { ownerId: string; taskText: string }>;
  workSummary(projectId: unknown): ProjectWorkSummary | null;
  workOverview(): WorkOverview;
  inspectWorkAttention(id: unknown): Promise<WorkAttentionInspectResult>;
  openAttentionTarget(target: import("../../../electron/attention-notifier.ts").AttentionTarget): Promise<void>;
  activateProject(id: string): Promise<FolderOpenedPayload | null>;
  verifyReport(id: unknown, generation: unknown): string | null;
  agentNeedsLogin(): Promise<boolean>;
  switchingProjects: Set<string>;
  projectClosePromises: Map<string, Promise<unknown>>;
  disposed: boolean;
  activeProjectId: string | null;
  projectSelectionAction: number;
  projectActivationGeneration: number;
  send: ReturnType<typeof vi.fn>;
  lastActivityKey: Map<string, string>;
  attentionNotifier: { noteActivity: ReturnType<typeof vi.fn> };
  sendInstances: ReturnType<typeof vi.fn>;
  sendTimelinePrefix: ReturnType<typeof vi.fn>;
  foldSidecarActivity(inst: Terminal, event: import("../../../electron/sidecar.ts").SidecarEvent): void;
  persistOpenProjects: ReturnType<typeof vi.fn>;
}

function fixture() {
  const primary: Workspace = { id: "ws-primary", root: "/projects/active", primary: true, terminalIds: new Set() };
  const candidate: Workspace = { id: "ws-candidate", root: "/worlds/candidate-A", primary: false, comparisonId: "comparison-1", terminalIds: new Set() };
  const project: Project = {
    id: "project-1", cwd: primary.root, terminalIds: new Set(),
    workspaces: new Map([[primary.id, primary], [candidate.id, candidate]]), activationGeneration: 0,
  };
  const main = new Function("basename", "activityFor", "activityView", "emptyActivityInput", "parseTerminalTarget", "projectWorkSummary", "workOverview", "formatVerifyContext", "activityKey", "activityToolTarget", "applyActivityEvent", "chooseProjectTerminal", compiled)(
    basename, activityFor, activityView, emptyActivityInput, parseTerminalTarget, projectWorkSummary, workOverview, formatVerifyContext, activityKey, activityToolTarget, applyActivityEvent, chooseProjectTerminal,
  ) as MainHarness;
  Object.assign(main, {
    projects: new Map([[project.id, project]]), runtime: new Map(), activityInputs: new Map(), dispatchRuns: new Map(),
    switchingProjects: new Set(), projectClosePromises: new Map(), disposed: false,
    terminalCloseRequests: new WeakMap(), dispatchWorkers: new Map(),
    activeProjectId: null, projectSelectionAction: 0, projectSelectionActionSeq: 0, projectActivationGeneration: 0,
    primaryWorkspace: (project: Project) => [...project.workspaces.values()].find((workspace) => workspace.primary),
    captureRendererSendTarget: () => null, agentNeedsLogin: async () => false,
    send: vi.fn(), persistOpenProjects: vi.fn(), lastActivityKey: new Map(), sendInstances: vi.fn(), sendTimelinePrefix: vi.fn(),
    attentionNotifier: { noteActivity: vi.fn() },
  });
  function add(id: string, overrides: Partial<Terminal> = {}): Terminal {
    const terminal: Terminal = {
      id, generation: 7, projectId: project.id, workspaceId: primary.id, cwd: primary.root,
      type: "agent", closed: false, busy: false, persist: true, pty: { hasExited: false }, model: "test-model", modified: new Map(), plan: [],
      verify: { state: "untested", command: null, summary: null }, verifyOutput: null,
      ...overrides,
    };
    main.runtime.set(id, terminal);
    project.terminalIds.add(id);
    project.workspaces.get(terminal.workspaceId)?.terminalIds.add(id);
    return terminal;
  }
  return { main, project, primary, candidate, add };
}

function historicalPass(): VerifyInfo {
  return invalidateVerify({
    state: "pass", command: "pnpm run test", summary: "12 passed",
    source: { workspaceId: "ws-primary", root: "/projects/active", tree: "a".repeat(40), revision: 3, observationEpoch: 2, generation: 4 },
    result: { state: "pass", exitCode: 0, startedAt: 1_700_000_000_000, finishedAt: 1_700_000_001_250 },
  }, "source changed after verification");
}

describe("main project work-summary orchestration", () => {
  it("wires the producer's exact intervention to roster, timeline and overview without aging on refresh", () => {
    const { main, project, add } = fixture();
    const owner = add("term-1");
    const intervention = { requestId: "approval-1", kind: "permission" as const, since: 1000 };
    const event = { bridgeId: "bridge", seq: 1, t: "intervention_requested" as const, ...intervention };
    main.foldSidecarActivity(owner, event);
    expect(main.workSummary(project.id)!.terminals[0]!.activity).toEqual({
      state: "blocked", reason: "permission-required", intervention,
    });
    expect(main.sendInstances).toHaveBeenCalledOnce(); expect(main.sendTimelinePrefix).toHaveBeenCalledOnce();
    main.foldSidecarActivity(owner, { ...event, seq: 2, since: 9000 });
    expect(main.sendInstances).toHaveBeenCalledOnce();
    expect(main.workOverview().projects[0]!.terminals[0]!.activity!.intervention).toEqual(intervention);
    const before = main.workOverview().items[0]!.id;
    main.foldSidecarActivity(owner, { ...event, seq: 3, requestId: "approval-2", since: 2000 });
    expect(main.sendInstances).toHaveBeenCalledTimes(2);
    expect(main.workOverview().items[0]!.id).not.toBe(before);
    main.foldSidecarActivity(owner, { bridgeId: "bridge", seq: 4, t: "intervention_resolved", requestId: "approval-1" });
    expect(main.sendInstances).toHaveBeenCalledTimes(2);
    main.foldSidecarActivity(owner, { bridgeId: "bridge", seq: 5, t: "intervention_resolved", requestId: "approval-2" });
    expect(main.sendInstances).toHaveBeenCalledTimes(3);
    expect(main.workSummary(project.id)!.terminals[0]!.activity!.intervention).toBeNull();
    expect(main.workOverview().items).toEqual([]);
  });

  it.each(["closed", "exited", "shell"])("does not publish an actionable picker on a %s terminal", (state) => {
    const { main, add } = fixture();
    const owner = add("term-1", { closed: state === "closed", pty: { hasExited: state === "exited" }, type: state === "shell" ? "shell" : "agent" });
    main.foldSidecarActivity(owner, { bridgeId: "bridge", seq: 1, t: "intervention_requested", requestId: "approval-1", kind: "permission", since: 1000 });
    expect(main.sendInstances).not.toHaveBeenCalled();
    expect(main.activityInputs.has(owner.id)).toBe(false);
  });

  it("projects hook-observed shell work and permissions without inventing activity for an unused shell", () => {
    const { main, project, add } = fixture();
    const shell = add("term-shell", { type: "shell", observesExternalHooks: true });
    expect(main.workSummary(project.id)!.terminals[0]!.activity).toBeNull();
    const working = applyActivityEvent(emptyActivityInput(), { t: "external_turn", seq: 1, at: 100 });
    main.activityInputs.set(shell.id, working);
    expect(main.workOverview().projects[0]).toMatchObject({ working: 1, attentionCount: 0,
      terminals: [{ activity: { state: "working" }, model: null, verify: null }] });
    const intervention = { requestId: "codex:Bash", kind: "permission" as const, since: 200 };
    main.activityInputs.set(shell.id, applyActivityEvent(working, { t: "intervention_requested", seq: 2, at: 200, ...intervention }));
    expect(main.workOverview().projects[0]).toMatchObject({ working: 0, attentionCount: 1,
      terminals: [{ activity: { state: "blocked", intervention } }] });
    expect(main.workOverview().items[0]).toMatchObject({ terminalId: shell.id, reason: "blocked",
      action: { kind: "terminal", terminalId: shell.id, generation: shell.generation } });
  });

  it("projects canonical retained candidate recovery even without a terminal", () => {
    const { main, project } = fixture();
    const recovery = { comparisonId: "cmp-failed", label: "B" as const, root: "/worlds/failed", version: 2,
      error: "Session did not start", recovery: "open" as const };
    project.worldlines = { recoverySummaries: vi.fn(() => [recovery]), list: () => [] };
    expect(main.workSummary(project.id)).toMatchObject({ terminals: [], candidateRecoveries: [recovery] });
    expect(project.worldlines.recoverySummaries).toHaveBeenCalledOnce();
    expect(main.runtime.size).toBe(0);
  });

  it.each([undefined, null, 1, {}, [], "", "missing-project", "p".repeat(65)])("rejects invalid or missing project %j", (projectId) => {
    const { main, add } = fixture();
    add("term-1");
    expect(main.workSummary(projectId)).toBeNull();
  });

  it("returns an empty summary for an existing project with no live terminals", () => {
    const { main, project } = fixture();
    expect(main.workSummary(project.id)).toEqual({ projectId: project.id, name: "active", root: project.cwd, terminals: [], candidateRecoveries: [] });
  });

  it("includes only live terminals in the requested project's authoritative roster", () => {
    const { main, project, add } = fixture();
    const owner = add("term-1", { modified: new Map([["one.ts", {}], ["two.ts", {}]]) });
    add("term-2", { type: "shell", model: "misleading-model", verify: { state: "fail", command: "runner", summary: "failed" } });
    add("term-closed", { closed: true });
    add("term-foreign", { projectId: "project-2" });
    add("term-unowned", { projectId: null });
    add("term-unlisted");
    project.terminalIds.delete("term-unlisted");
    project.terminalIds.add("term-missing");
    main.projects.set("project-2", { ...project, id: "project-2", terminalIds: new Set(["term-foreign"]) });
    main.activityInputs.set(owner.id, { ...emptyActivityInput(), sidecarHeld: true });
    main.activityInputs.set("term-2", { ...emptyActivityInput(), lastBoundary: "agent_start" });

    const summary = main.workSummary(project.id)!;
    expect(summary.terminals.map((terminal) => terminal.terminalId)).toEqual(["term-1", "term-2"]);
    expect(summary.terminals[0]).toMatchObject({
      generation: 7, model: "test-model", trackedChanges: 2,
      activity: { state: "blocked", reason: "sidecar-paused", intervention: null }, attention: ["blocked"],
    });
    expect(summary.terminals[1]).toMatchObject({ type: "shell", activity: null, verify: null, model: null, attention: [] });
  });

  it("uses workspaceOfTerminal assignment rather than cwd to identify the source area", () => {
    const { main, project, primary, candidate, add } = fixture();
    add("term-primary", { cwd: candidate.root });
    add("term-candidate", { cwd: primary.root, workspaceId: candidate.id });
    add("term-unassigned", { cwd: primary.root, workspaceId: "missing-workspace" });
    const terminals = main.workSummary(project.id)!.terminals;
    expect(terminals[0]!.workArea).toEqual({ workspaceId: primary.id, root: primary.root, kind: "project", comparisonId: null });
    expect(terminals[1]!.workArea).toEqual({ workspaceId: candidate.id, root: candidate.root, kind: "candidate", comparisonId: "comparison-1" });
    expect(terminals[2]!.workArea).toBeNull();
  });

  it("preserves dispatch results after a worker disappears and fences live assignments to the same source", () => {
    const { main, project, candidate, add } = fixture();
    const owner = add("term-owner");
    add("term-worker", { generation: 9 });
    add("term-candidate", { workspaceId: candidate.id });
    add("term-foreign", { projectId: "project-2" });
    add("term-closed", { closed: true });
    add("term-shell", { type: "shell" });
    const finished: PlanTask = { text: "Finished work", paths: ["done.ts"], state: "done", dispatchResult: { workerId: "term-gone", outcome: "completed" } };
    owner.plan = [
      finished,
      { text: "Incomplete attempt", paths: [], state: "pending", dispatchResult: { workerId: "term-gone", outcome: "incomplete" } },
      ...["term-worker", "term-candidate", "term-foreign", "term-closed", "term-shell", "term-missing"].map((workerId): PlanTask => ({
        text: `Assigned to ${workerId}`, paths: [], state: "active", workerId,
        dispatchResult: { workerId: "term-gone", outcome: "failed" },
      })),
    ];
    main.dispatchRuns.set("term-worker", { ownerId: owner.id, taskText: "Assigned to term-worker" });
    let tasks = main.workSummary(project.id)!.terminals[0]!.tasks;
    expect(tasks[0]).toEqual({ task: finished, worker: null, candidate: null, attention: ["pending-review"],
      nextAction: { kind: "plan", terminalId: owner.id, generation: owner.generation, taskText: finished.text } });
    expect(tasks[1]).toMatchObject({ worker: null, attention: ["task-incomplete"], task: { dispatchResult: { outcome: "incomplete" } } });
    expect(tasks[2]).toMatchObject({ worker: { terminalId: "term-worker", generation: 9 }, attention: [], nextAction: { kind: "terminal", terminalId: "term-worker", generation: 9 } });
    for (const task of tasks.slice(3)) expect(task).toMatchObject({ worker: null, attention: ["worker-unavailable"], nextAction: { kind: "plan", terminalId: owner.id, generation: owner.generation } });

    main.runtime.delete("term-worker");
    tasks = main.workSummary(project.id)!.terminals[0]!.tasks;
    expect(tasks[2]).toMatchObject({ worker: null, attention: ["worker-unavailable"], task: { workerId: "term-worker", dispatchResult: { workerId: "term-gone", outcome: "failed" } } });
    expect(tasks[0]!.task.dispatchResult).toEqual(finished.dispatchResult);
  });
});

describe("main project activation IPC intent", () => {
  function handler(main: MainHarness) {
    let invoke: ts.CallExpression | undefined;
    function find(node: ts.Node): void {
      if (ts.isCallExpression(node) && node.expression.getText(sourceFile) === "ipcMain.handle"
        && ts.isStringLiteral(node.arguments[0]!) && node.arguments[0].text === "project:activate") invoke = node;
      ts.forEachChild(node, find);
    }
    find(methods.get("registerIpc")!);
    if (!invoke) throw new Error("project activation IPC is missing");
    let callback!: (event: unknown, id: unknown, intent: unknown) => Promise<ProjectActivateResult>;
    const code = ts.transpileModule(invoke.getText(sourceFile), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    new Function("ipcMain", code).call(main, { handle: (_channel: string, registered: typeof callback) => { callback = registered; } });
    return callback;
  }

  it.each([undefined, null, "unknown", {}, []])("refuses missing or invalid intent %j without admitting a terminal", async (intent) => {
    const { main, project, add } = fixture(); add("term-1"); const before = main.activeProjectId;
    const auth = vi.spyOn(main, "agentNeedsLogin");
    expect(await handler(main)({}, project.id, intent)).toEqual({ ok: false });
    expect(main.activeProjectId).toBe(before); expect(main.send).not.toHaveBeenCalled(); expect(auth).not.toHaveBeenCalled();
  });

  it.each(["entry", "context"] as const)("admits a typed exact terminal for %s and refuses a missing project", async (intent) => {
    const { main, project, add } = fixture(); const owner = add("term-1"); const activate = handler(main);
    expect(await activate({}, "missing", intent)).toEqual({ ok: false });
    expect(main.send).not.toHaveBeenCalled();
    expect(await activate({}, project.id, intent)).toMatchObject({ ok: true,
      folder: { projectId: project.id, terminal: { id: owner.id, generation: owner.generation } } });
  });
});

describe("main global attention and validated inspection", () => {
  function attentionFixture() {
    const state = fixture();
    const owner = state.add("term-1", { plan: [{ text: "Recover task", paths: [], state: "pending", dispatchResult: { workerId: "gone", outcome: "incomplete" } }] });
    const item = state.main.workOverview().items[0]!;
    return { ...state, owner, item };
  }

  it("attributes global facts exactly like individual project summaries with one scoped roster pass", () => {
    const { main, project, candidate, add } = fixture();
    const owner = add("term-1", { workspaceId: candidate.id, verify: { state: "timeout", command: "test", summary: "timed out" } });
    const second: Project = { ...project, id: "project-2", cwd: "/elsewhere/active", terminalIds: new Set(["term-2"]), activationGeneration: 0 };
    main.projects.set(second.id, second);
    add("term-2", { projectId: second.id });
    project.terminalIds.delete("term-2");
    main.activityInputs.set("term-2", { ...emptyActivityInput(), lastBoundary: "agent_start" });
    add("term-closed", { closed: true, verify: { state: "fail", command: "test", summary: "failed" } });
    add("term-unlisted", { verify: { state: "fail", command: "test", summary: "failed" } });
    project.terminalIds.delete("term-unlisted");
    const single = [...main.projects.keys()].map((id) => main.workSummary(id)!);
    const lookups = vi.spyOn(main.runtime, "get");
    expect(main.workOverview()).toEqual(workOverview(single));
    // Includes workspaceOfTerminal/projectOfTerminal's constant-time owner lookup.
    expect(lookups.mock.calls.length).toBeLessThanOrEqual(6);
    expect(main.workOverview().items[0]).toMatchObject({ projectId: project.id, terminalId: owner.id, workArea: { root: candidate.root } });
    expect(main.workOverview().projects[1]).toMatchObject({ projectId: second.id, working: 1, attentionCount: 0 });
  });

  it("returns the exact owner and task for native Plan Board focus after Attention activation", async () => {
    const { main, add } = fixture();
    const failed: PlanTask = { text: "Exact saved task", paths: ["hello.txt"], state: "pending",
      dispatchResult: { workerId: "gone", outcome: "failed" } };
    add("other-owner", { plan: [structuredClone(failed)] });
    const owner = add("exact-owner", { plan: [{ ...failed, text: "Earlier task" }, failed] });
    const item = main.workOverview().items.find((item) => item.terminalId === owner.id && item.taskText === failed.text)!;
    expect(await main.inspectWorkAttention(item.id)).toMatchObject({ ok: true,
      action: { kind: "plan", terminalId: owner.id, generation: owner.generation, taskText: failed.text } });
    expect(owner.plan).toEqual([{ ...failed, text: "Earlier task" }, failed]);
  });

  it("reads all canonical tasks and source areas without mutation or heavy runtime payloads", () => {
    const { main, project, primary, candidate, add } = fixture();
    const pending: PlanTask = { text: "Pending task", paths: ["pending.ts"], state: "pending" };
    const done: PlanTask = { text: "Done task", paths: ["done.ts"], state: "done", dispatchResult: { workerId: "gone", outcome: "completed" } };
    const owner = add("term-owner", { plan: [pending, done], modified: new Map([["private.ts", { diff: "large private diff" }]]), verifyOutput: "large verification output" });
    Object.assign(owner, { buffer: "large terminal buffer", diff: "large source diff" });
    add("term-candidate", { workspaceId: candidate.id, cwd: primary.root });
    add("term-shell", { type: "shell", workspaceId: candidate.id });
    main.activityInputs.set("term-shell", { ...emptyActivityInput(), lastBoundary: "agent_start" });
    const before = structuredClone({ runtime: main.runtime, activity: main.activityInputs, project });
    const single = main.workSummary(project.id)!;
    const overview = main.workOverview();
    expect(overview.projects).toEqual([{ ...single, working: 0, attentionCount: 1 }]);
    expect(overview.items).toEqual([expect.objectContaining({ reason: "pending-review", taskText: done.text,
      action: { kind: "plan", terminalId: owner.id, generation: owner.generation, taskText: done.text } })]);
    expect(overview.projects[0]!.terminals[0]!.tasks.map(({ task }) => task)).toEqual([pending, done]);
    expect(overview.projects[0]!.terminals[1]!.workArea).toEqual({ workspaceId: candidate.id, root: candidate.root, kind: "candidate", comparisonId: candidate.comparisonId });
    expect(overview.projects[0]!.terminals[2]).toMatchObject({ type: "shell", activity: null, verify: null, model: null });
    for (const terminal of overview.projects[0]!.terminals) {
      for (const key of ["buffer", "diff", "modified", "verifyOutput"]) expect(terminal).not.toHaveProperty(key);
    }
    expect(JSON.stringify(overview)).not.toContain("large");
    expect(JSON.stringify(overview)).not.toContain("private.ts");
    expect(main.workOverview()).toEqual(overview);
    expect({ runtime: main.runtime, activity: main.activityInputs, project }).toEqual(before);
    expect(main.send).not.toHaveBeenCalled();
    expect(main.persistOpenProjects).not.toHaveBeenCalled();
  });

  it("revalidates pending-review navigation against the exact retained capture and lifecycle", async () => {
    const { main, project, add } = fixture();
    const result: PlanTask = { text: "Review retained result", paths: ["done.ts"], state: "done",
      dispatchResult: { workerId: "gone", outcome: "completed" }, candidate: { comparisonId: "cmp-result", label: "A" } };
    add("term-owner", { plan: [result] });
    const area: WorldlineSummary = { id: "cmp-result-A", comparisonId: "cmp-result", label: "A", role: "session",
      root: "/worlds/result", version: 2, state: "settled", error: null, headStateId: "captured-result",
      comparisonBaseStateId: "base", promotionBaseStateId: "base", sourceRunId: null, terminalId: null,
      sessionFile: null, model: "test-model", thinkingLevel: null, createdAt: 1 };
    project.worldlines = { recoverySummaries: () => [], list: () => [area] };
    const item = main.workOverview().items[0]!;
    expect(item.reason).toBe("pending-review");
    expect((await main.inspectWorkAttention(item.id)).ok).toBe(true);
    expect(main.workOverview().items).toContainEqual(item);
    area.headStateId = "replacement-capture";
    expect((await main.inspectWorkAttention(item.id)).ok).toBe(false);
    const current = main.workOverview().items[0]!;
    let release!: (value: boolean) => void;
    main.agentNeedsLogin = () => new Promise((resolve) => { release = resolve; });
    const inspection = main.inspectWorkAttention(current.id);
    area.state = "promoted";
    release(false);
    expect((await inspection).ok).toBe(false);
    expect(main.workOverview().items).toEqual([]);
    expect(result.dispatchResult?.outcome).toBe("completed");
  });

  it("uses actual activation, returns exact navigation, and never resolves recorded attention", async () => {
    const { main, project, owner, item } = attentionFixture();
    const before = structuredClone(owner.plan);
    const result = await main.inspectWorkAttention(item.id);
    expect(result).toEqual({ ok: true, folder: { cwd: project.cwd, projectId: project.id,
      workspaceId: "ws-primary", activationGeneration: 1, needsLogin: false,
      terminal: { id: owner.id, generation: owner.generation }, projectRoot: project.cwd, primaryWorkspaceId: "ws-primary" }, action: item.action });
    expect(main.send).toHaveBeenCalledWith("folder:opened", expect.objectContaining({ activationGeneration: 1 }), null);
    expect(main.activeProjectId).toBe(project.id);
    expect(main.workOverview().items).toContainEqual(item);
    expect(owner.plan).toEqual(before);
    expect(owner.verify.state).toBe("untested");
    expect(owner.modified.size).toBe(0);
    expect((await main.inspectWorkAttention(item.id)).ok).toBe(true);
    expect(main.workOverview().items).toContainEqual(item);
  });

  it.each([undefined, null, 42, {}, [], "", "work-", `work-${"a".repeat(63)}`, `work-${"A".repeat(64)}`, `work-${"a".repeat(65)}`, `work-${"0".repeat(64)}`])("rejects malformed or missing id %j without navigation", async (id) => {
    const { main } = attentionFixture();
    const activation = vi.spyOn(main, "activateProject");
    expect((await main.inspectWorkAttention(id)).ok).toBe(false);
    expect(activation).not.toHaveBeenCalled();
    expect(main.projectSelectionAction).toBe(0);
  });

  const mutations = ["closed", "missing", "recycled", "reassigned", "unlisted", "source-moved", "workspace-moved", "source-removed", "project-root-moved", "task-text", "task-index", "attempt-changed", "retry-assigned", "resolved", "project-closed", "closing", "switching", "disposed"] as const;
  function mutate(kind: typeof mutations[number], state: ReturnType<typeof attentionFixture>) {
    const { main, project, owner, primary } = state;
    if (kind === "closed") owner.closed = true;
    if (kind === "missing") main.runtime.delete(owner.id);
    if (kind === "recycled") owner.generation++;
    if (kind === "reassigned") owner.projectId = "other-project";
    if (kind === "unlisted") project.terminalIds.delete(owner.id);
    if (kind === "source-moved") primary.root = "/moved";
    if (kind === "workspace-moved") owner.workspaceId = "ws-candidate";
    if (kind === "source-removed") project.workspaces.delete(primary.id);
    if (kind === "project-root-moved") project.cwd = "/another-project-root";
    if (kind === "attempt-changed") owner.plan[0]!.dispatchResult!.outcome = "failed";
    if (kind === "retry-assigned") {
      const worker = state.add("term-retry", { generation: 10 });
      owner.plan[0]!.workerId = worker.id;
    }
    if (kind === "switching") main.switchingProjects.add(project.id);
    if (kind === "disposed") main.disposed = true;
    if (kind === "task-text") owner.plan[0]!.text = "Replaced task";
    if (kind === "task-index") owner.plan.unshift({ text: "New task", paths: [], state: "pending" });
    if (kind === "resolved") owner.plan[0]!.state = "done";
    if (kind === "project-closed") main.projects.delete(project.id);
    if (kind === "closing") main.projectClosePromises.set(project.id, new Promise(() => {}));
  }

  it.each(mutations)("rejects %s attention before activation", async (kind) => {
    const state = attentionFixture();
    mutate(kind, state);
    const activation = vi.spyOn(state.main, "activateProject");
    expect((await state.main.inspectWorkAttention(state.item.id)).ok).toBe(false);
    expect(activation).not.toHaveBeenCalled();
  });

  it.each(mutations)("revalidates %s attention after asynchronous activation", async (kind) => {
    const state = attentionFixture();
    let release!: (value: boolean) => void;
    state.main.agentNeedsLogin = () => new Promise((resolve) => { release = resolve; });
    const inspection = state.main.inspectWorkAttention(state.item.id);
    mutate(kind, state);
    release(false);
    expect((await inspection).ok).toBe(false);
  });

  it.each(["another-project", "same-project", "new-selection", "activation-epoch", "disposed"] as const)("does not return a stale action when %s wins navigation", async (race) => {
    const { main, project, item } = attentionFixture();
    let release!: (value: boolean) => void;
    main.agentNeedsLogin = () => new Promise((resolve) => { release = resolve; });
    const inspection = main.inspectWorkAttention(item.id);
    const firstRelease = release;
    if (race === "another-project" || race === "same-project") {
      const target = race === "same-project" ? project : { ...project, id: "project-2", activationGeneration: 0 };
      main.projects.set(target.id, target);
      const newer = main.activateProject(target.id);
      release(false);
      expect(await newer).not.toBeNull();
    }
    if (race === "new-selection") main.projectSelectionAction++;
    if (race === "activation-epoch") main.projectActivationGeneration++;
    if (race === "disposed") main.disposed = true;
    firstRelease(false);
    expect((await inspection).ok).toBe(false);
  });

  it("revalidates after activateProject has produced a payload but before inspection resumes", async () => {
    const { main, item } = attentionFixture();
    const activate = main.activateProject.bind(main);
    main.activateProject = async (id) => {
      const folder = await activate(id);
      main.projectSelectionAction++;
      return folder;
    };
    expect((await main.inspectWorkAttention(item.id)).ok).toBe(false);
    expect(main.send).toHaveBeenCalledTimes(1);
  });
});

describe("main generation-fenced Verify report", () => {
  it("uses canonical formatting and retains a stale pass's historical execution and output", () => {
    const { main, project, add } = fixture();
    const owner = add("term-1", { verify: historicalPass(), verifyOutput: "12 tests passed\nhistorical execution output" });
    const report = main.verifyReport(owner.id, owner.generation);
    expect(report).toBe(formatVerifyContext(owner.verify, owner.verifyOutput));
    expect(report).toContain("**Status:** ⚠️ OUTDATED");
    expect(report).toContain("**Validity:** source changed after verification");
    expect(report).toContain("**Historical execution:** ✅ PASSED (exit code 0)");
    expect(report).toContain("**Elapsed:** 1250 ms");
    expect(report).toContain(`**Tree:** ${"a".repeat(40)}`);
    expect(report).toContain("historical execution output");
    expect(main.workSummary(project.id)!.terminals[0]).toMatchObject({ verify: owner.verify, attention: ["verify-stale"] });
    expect(main.workOverview().items[0]?.action).toEqual({ kind: "evidence", terminalId: owner.id, generation: 7 });
  });

  it("does not substitute the latest generation when a terminal id is recycled", () => {
    const { main, add } = fixture();
    const owner = add("term-1", { verify: historicalPass() });
    expect(main.verifyReport(owner.id, 7)).not.toBeNull();
    add(owner.id, { generation: 8, verifyOutput: "replacement output" });
    expect(main.verifyReport(owner.id, 7)).toBeNull();
    expect(main.verifyReport(owner.id, 8)).toBe(formatVerifyContext(main.runtime.get(owner.id)!.verify, "replacement output"));
  });

  it.each([
    [undefined, 7], [null, 7], [42, 7], [{ id: "term-1" }, 7], ["", 7], [" ", 7], ["t".repeat(65), 7],
    ["term-1", undefined], ["term-1", null], ["term-1", "7"], ["term-1", 0], ["term-1", -1],
    ["term-1", 1.5], ["term-1", Number.NaN], ["term-1", Infinity], ["term-1", Number.MAX_SAFE_INTEGER + 1],
    ["term-1", 6], ["term-missing", 7],
  ])("rejects malformed, missing, or mismatched target (%j, %j)", (id, generation) => {
    const { main, add } = fixture();
    add("term-1");
    expect(main.verifyReport(id, generation)).toBeNull();
  });

  it.each(["closed", "shell", "unowned", "removed-project"] as const)("rejects a %s terminal even with the exact generation", (reason) => {
    const { main, project, add } = fixture();
    const owner = add("term-1", { verify: historicalPass() });
    if (reason === "closed") owner.closed = true;
    if (reason === "shell") owner.type = "shell";
    if (reason === "unowned") owner.projectId = null;
    if (reason === "removed-project") main.projects.delete(project.id);
    expect(main.verifyReport(owner.id, owner.generation)).toBeNull();
  });

  it("keeps the canonical missing-output explanation for restored historical evidence", () => {
    const { main, add } = fixture();
    const owner = add("term-1", { verify: historicalPass(), verifyOutput: null });
    expect(main.verifyReport(owner.id, owner.generation)).toBe(formatVerifyContext(owner.verify, null));
    expect(main.verifyReport(owner.id, owner.generation)).toContain("**Output:** not retained for this historical run");
  });
});

it("registers the canonical overview and inspection through the capability-gated IPC facade and forwards exact preload targets", () => {
  const registrar = methods.get("registerIpc")!.getText(sourceFile);
  expect(registrar).toContain("this.handleIpc(channel, listener)");
  expect(registrar).toContain('ipcMain.handle("work:overview"');
  expect(registrar).toContain("return this.workOverview()");
  expect(registrar).toContain('ipcMain.handle("work:inspect", async (_e, id: unknown)');
  expect(registrar).toContain("return this.inspectWorkAttention(id)");
  expect(registrar).not.toContain('electronIpcMain.handle("work:overview"');
  expect(registrar).not.toContain('electronIpcMain.handle("work:inspect"');
  expect(registrar).not.toContain('ipcMain.handle("project:work-summary"');
  expect(registrar).toContain('ipcMain.handle("verify:report", (_e, id: unknown, generation: unknown) => this.verifyReport(id, generation))');
  expect(registrar).not.toContain('electronIpcMain.handle("verify:report"');
  const preload = readFileSync(new URL("../../../electron/preload.ts", import.meta.url), "utf8");
  expect(preload).toContain('getWorkOverview: () => ipcRenderer.invoke("work:overview")');
  expect(preload).not.toContain("getProjectWorkSummary");
  expect(preload).toContain('getVerifyReport: (terminalId, generation) => ipcRenderer.invoke("verify:report", terminalId, generation)');
  expect(preload).toContain("electronIpcRenderer.invoke(channel, ...args, rendererCapability)");
});

describe("native notification click routing (openAttentionTarget)", () => {
  it("resolves verify:fail via inspectWorkAttention and pushes work:reveal with the activated folder", async () => {
    const { main, project, add } = fixture();
    const owner = add("term-1", { verify: { state: "fail", command: "pnpm test", summary: "1 failed" } });
    await main.openAttentionTarget({ projectId: project.id, projectName: "active", terminalId: owner.id, reason: "verify:fail" });
    expect(main.send).toHaveBeenCalledWith("work:reveal", {
      folder: {
        cwd: project.cwd,
        projectId: project.id,
        workspaceId: "ws-primary",
        activationGeneration: 1,
        needsLogin: false,
        terminal: { id: owner.id, generation: owner.generation },
        projectRoot: project.cwd,
        primaryWorkspaceId: "ws-primary",
      },
      action: { kind: "evidence", terminalId: owner.id, generation: owner.generation },
    });
  });

  it("activates the project and reveals the terminal on verify:pass even with no attention row", async () => {
    const { main, project, add } = fixture();
    const owner = add("term-1", { verify: { state: "pass", command: "pnpm test", summary: "all passed" } });
    await main.openAttentionTarget({ projectId: project.id, projectName: "active", terminalId: owner.id, reason: "verify:pass" });
    expect(main.send).toHaveBeenCalledWith("work:reveal", {
      folder: {
        cwd: project.cwd,
        projectId: project.id,
        workspaceId: "ws-primary",
        activationGeneration: 1,
        needsLogin: false,
        terminal: { id: owner.id, generation: owner.generation },
        projectRoot: project.cwd,
        primaryWorkspaceId: "ws-primary",
      },
      action: { kind: "terminal", terminalId: owner.id, generation: owner.generation },
    });
  });
});
