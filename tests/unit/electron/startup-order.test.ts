import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// Execute the production start method, without importing Electron's entrypoint
// or starting real processes. Only its I/O boundaries are replaced.
const main = readFileSync(new URL("../../../electron/main.ts", import.meta.url), "utf8");
const method = main.match(/  async start\(\): Promise<void> \{[\s\S]*?\n  \}/)?.[0];
if (!method) throw new Error("main startup method not found");
const code = ts.transpileModule(`return ({ ${method} }).start;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

describe("initial project restoration", () => {
  it.each([false, true])("gates renderer hydration without delaying the window for restoration (hidden=%s)", async (hiddenWindow) => {
    const windowShown = deferred();
    const windowLoaded = deferred();
    const projectsRestored = deferred();
    const updater = { start: vi.fn() };
    const hideDock = vi.fn();
    const start = new Function("mkdir", "createAppUpdater", "detectShells", "process", "stat", "pendingOpenPath", "pendingOpenPromise", "E2E_HIDDEN_WINDOW", "app", code)(
      async () => {},
      () => updater,
      () => {},
      { argv: [], env: { TERMINA_INITIAL_CWD: "/fixture/project" } },
      async () => ({}),
      null,
      null,
      hiddenWindow,
      { dock: { hide: hideDock } },
    );
    const app = {
      initialRestorePromise: null as Promise<void> | null,
      coreSessionRoot: () => "/fixture/core",
      worldsRoot: "/fixture/worlds",
      canonicalPath: async (path: string) => path,
      preferencesStore: { load: async () => ({ shortcuts: {} }) },
      registerIpc: () => {},
      registerMediaProtocol: () => {},
      startLoginHintWatch: () => {},
      prepareEventsDir: async () => {},
      cleanupStaleDispatchFiles: async () => {},
      parseTargetCwdFromArgv: () => null,
      tailer: { onEvent: null, start: () => {} },
      bindSidecarHold: () => {},
      schedules: { start: () => {} },
      createWindow: () => {
        windowShown.resolve();
        return windowLoaded.promise;
      },
      restoreInitialProjects: vi.fn(() => projectsRestored.promise),
    };

    const started = start.call(app);
    // open-file / second-instance can land during boot I/O: the barrier
    // exists before start() first yields.
    expect(app.initialRestorePromise).toBeInstanceOf(Promise);
    try {
      await windowShown.promise;
      // project:list / terminals:list must already have a barrier to await
      // when the renderer boots during loadFile, not an empty early snapshot.
      expect(app.initialRestorePromise).toBeInstanceOf(Promise);
      expect(app.restoreInitialProjects).not.toHaveBeenCalled();
      let hydrated = false;
      void app.initialRestorePromise!.then(() => { hydrated = true; });

      windowLoaded.resolve();
      await started;
      expect(updater.start).toHaveBeenCalledOnce();
      expect(hideDock).toHaveBeenCalledTimes(hiddenWindow ? 1 : 0);
      expect(app.restoreInitialProjects).toHaveBeenCalledWith("/fixture/project", null);
      expect(hydrated).toBe(false);

      projectsRestored.resolve();
      await app.initialRestorePromise;
      expect(hydrated).toBe(true);
    } finally {
      windowLoaded.resolve();
      projectsRestored.resolve();
      await started;
      await app.initialRestorePromise;
    }
  });

  it("awaits pendingOpenPromise before checking initial path or opening the window", async () => {
    const pendingOpen = deferred();
    const projectsRestored = deferred();
    let windowCreated = false;
    let statCalled = false;
    const start = new Function("mkdir", "createAppUpdater", "detectShells", "process", "stat", "pendingOpenPath", "pendingOpenPromise", "E2E_HIDDEN_WINDOW", "app", code)(
      async () => {},
      () => ({ start: () => {} }),
      () => {},
      { argv: [], env: {} },
      async () => {
        statCalled = true;
        return {};
      },
      "/pending/project",
      pendingOpen.promise,
      true,
      { dock: { hide: () => {} } },
    );
    const app = {
      initialRestorePromise: null as Promise<void> | null,
      coreSessionRoot: () => "/fixture/core",
      worldsRoot: "/fixture/worlds",
      canonicalPath: async (path: string) => path,
      preferencesStore: { load: async () => ({ shortcuts: {} }) },
      registerIpc: () => {},
      registerMediaProtocol: () => {},
      startLoginHintWatch: () => {},
      prepareEventsDir: async () => {},
      cleanupStaleDispatchFiles: async () => {},
      parseTargetCwdFromArgv: () => null,
      tailer: { onEvent: null, start: () => {} },
      bindSidecarHold: () => {},
      schedules: { start: () => {} },
      createWindow: async () => { windowCreated = true; },
      restoreInitialProjects: vi.fn(() => projectsRestored.promise),
    };

    const started = start.call(app);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(statCalled).toBe(false);
    expect(windowCreated).toBe(false);

    pendingOpen.resolve();
    await started;
    expect(statCalled).toBe(true);
    expect(windowCreated).toBe(true);
    expect(app.restoreInitialProjects).toHaveBeenCalledWith("/pending/project", null);
    projectsRestored.resolve();
    await app.initialRestorePromise;
  });
});

describe("failed boot", () => {
  it("settles the restoration barrier so quit and gated IPC do not wait forever", async () => {
    const start = new Function("mkdir", "createAppUpdater", "detectShells", "process", "stat", "pendingOpenPath", "pendingOpenPromise", "E2E_HIDDEN_WINDOW", "app", code)(
      async () => { throw new Error("EACCES"); },
      () => ({ start: () => {} }),
      () => {},
      { argv: [], env: {} },
      async () => { throw new Error("ENOENT"); },
      null,
      null,
      true,
      { dock: { hide: () => {} } },
    );
    const app = { initialRestorePromise: null as Promise<void> | null, coreSessionRoot: () => "/fixture/core" };
    await expect(start.call(app)).rejects.toThrow("EACCES");
    await expect(app.initialRestorePromise).resolves.toBeUndefined();
  });
});

const restoreMethod = main.match(/  private async restoreInitialProjects\([\s\S]*?\n  \}/)?.[0];
if (!restoreMethod) throw new Error("initial restore method not found");
const restoreCode = ts.transpileModule(`return ({ ${restoreMethod.replace("private async", "async")} }).restoreInitialProjects;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

describe("initial restoration barrier", () => {
  function harness(env: Record<string, string>, fail: (root: string) => boolean, canonicalFails = false) {
    const restore = new Function("process", "stat", restoreCode)(
      { env },
      async () => ({ isDirectory: () => true }),
    );
    const opened: string[] = [];
    const app = {
      preferences: { openProjects: ["/stored/a"], activeProject: null },
      projects: new Map(),
      activeProjectId: null,
      canonicalPath: async (path: string) => {
        if (canonicalFails) throw new Error("ENOENT");
        return path;
      },
      openProject: vi.fn(async (root: string) => {
        if (fail(root)) throw new Error("journal is unreadable");
        opened.push(root);
      }),
      activateProject: vi.fn(),
      sendInstances: vi.fn(),
    };
    return { app, opened, run: (cwd: string, cli: string | null) => restore.call(app, cwd, cli) as Promise<void> };
  }

  it("resolves when the fixture project cannot open", async () => {
    const { app, run } = harness({ TERMINA_INITIAL_CWD: "/broken" }, () => true);
    await expect(run("/broken", null)).resolves.toBeUndefined();
    expect(app.sendInstances).toHaveBeenCalledOnce();
  });

  it("resolves and keeps stored projects when the CLI target cannot open", async () => {
    const { app, opened, run } = harness({}, (root) => root === "/broken");
    await expect(run("/broken", "/broken")).resolves.toBeUndefined();
    expect(opened).toEqual(["/stored/a"]);
    expect(app.sendInstances).toHaveBeenCalledOnce();
  });

  it("resolves when the CLI target disappears before canonicalization", async () => {
    const { app, run } = harness({}, () => false, true);
    await expect(run("/gone", "/gone")).resolves.toBeUndefined();
    expect(app.sendInstances).toHaveBeenCalledOnce();
  });
});

const openMethod = main.match(/  private async openProject\([\s\S]*?\n  \}/)?.[0];
if (!openMethod) throw new Error("project open method not found");
const openCode = ts.transpileModule(`return ({ ${openMethod.replace("private async", "async")} }).openProject;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

describe("project open", () => {
  it("leaves no registered or active project when promotion recovery refuses the root", async () => {
    const openProject = new Function("nextProjectId", "lstat", "recoverPromotionJournals", openCode)(
      () => "p-new",
      async () => ({ isDirectory: () => true, isSymbolicLink: () => false, dev: 1n, ino: 2n }),
      async () => { throw new Error("promotion journal root is unproven"); },
    );
    const app = {
      projects: new Map([["p-old", { id: "p-old" }]]),
      switchingProjects: new Set<string>(),
      activeProjectId: "p-old",
      projectSelectionAction: 1,
      projectActivationGeneration: 4,
      worldsRoot: "/worlds",
      beginProjectSelectionAction: () => 1,
      captureRendererSendTarget: () => null,
      canonicalPath: async (path: string) => path,
      nextProjectActivationGeneration: vi.fn(() => 5),
      createWorkspace: vi.fn(),
      persistOpenProjects: vi.fn(),
    };
    await expect(openProject.call(app, "/project")).rejects.toThrow("unproven");
    expect([...app.projects.keys()]).toEqual(["p-old"]);
    expect(app.activeProjectId).toBe("p-old");
    expect(app.nextProjectActivationGeneration).not.toHaveBeenCalled();
    expect(app.createWorkspace).not.toHaveBeenCalled();
    expect(app.switchingProjects.size).toBe(0);
  });
});

describe("initial restoration focus", () => {
  it("refocuses the stored project after each open rewrote the saved focus", async () => {
    const restore = new Function("process", "stat", restoreCode)(
      { env: {} },
      async () => ({ isDirectory: () => true }),
    );
    const app = {
      preferences: { openProjects: ["/a", "/b", "/c"], activeProject: "/a" },
      projects: new Map<string, { id: string; canonicalRoot: string }>(),
      activeProjectId: null as string | null,
      canonicalPath: async (path: string) => path,
      // Like persistOpenProjects, every open stores itself as the focus.
      openProject: async (root: string) => {
        const id = `p${app.projects.size + 1}`;
        app.projects.set(id, { id, canonicalRoot: root });
        app.activeProjectId = id;
        app.preferences = { openProjects: [...app.projects.values()].map((p) => p.canonicalRoot), activeProject: root };
      },
      activateProject: vi.fn(async (id: string) => { app.activeProjectId = id; }),
      sendInstances: vi.fn(),
    };
    await restore.call(app, null, null);
    expect(app.activateProject).toHaveBeenCalledWith("p1");
    expect(app.activeProjectId).toBe("p1");
  });
});

const openOrActivateMethod = main.match(/  private async openOrActivateProject\([\s\S]*?\n  \}/)?.[0];
if (!openOrActivateMethod) throw new Error("open-or-activate method not found");
const openOrActivateCode = ts.transpileModule(`return ({ ${openOrActivateMethod.replace("private async", "async")} }).openOrActivateProject;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

describe("concurrent opens of one folder", () => {
  it("builds one project and activates it for the second request", async () => {
    const openOrActivate = new Function(openOrActivateCode)();
    const opening = deferred();
    const app = {
      projects: new Map<string, { id: string; canonicalRoot: string }>(),
      projectOpens: new Map(),
      // The second spelling resolves to the same folder.
      canonicalPath: async () => "/real/project",
      openProject: vi.fn(async () => {
        await opening.promise;
        const project = { id: "p1", canonicalRoot: "/real/project" };
        app.projects.set(project.id, project);
        return project;
      }),
      activateProject: vi.fn(async () => ({})),
    };
    const first = openOrActivate.call(app, "/real/project", 1, null);
    const second = openOrActivate.call(app, "/link/project", 2, null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    opening.resolve();
    await expect(first).resolves.toEqual({ cwd: "/real/project" });
    await expect(second).resolves.toEqual({ cwd: "/link/project" });
    expect(app.openProject).toHaveBeenCalledOnce();
    expect(app.activateProject).toHaveBeenCalledWith("p1", null, 2);
    expect(app.projectOpens.size).toBe(0);
  });
});
