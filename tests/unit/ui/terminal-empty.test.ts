import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTerminalEmpty } from "../../../src/main/terminal-empty.ts";
import { installFakeDom } from "./fake-dom.ts";

let dom: ReturnType<typeof installFakeDom>;
let view: ReturnType<typeof createTerminalEmpty>;
beforeEach(() => { dom = installFakeDom(); });
afterEach(() => { view?.dispose(); dom.cleanup(); });

function harness() {
  const element = dom.document.createElement("section");
  element.hidden = true;
  const welcome = dom.document.createElement("div"); welcome.id = "terminal-empty-welcome"; welcome.hidden = true;
  const openProject = dom.document.createElement("button"); openProject.id = "btn-empty-open-project"; openProject.hidden = true;
  welcome.append(openProject);

  const terminalView = dom.document.createElement("div"); terminalView.id = "terminal-empty-terminal"; terminalView.hidden = true;
  const agent = dom.document.createElement("button"); agent.id = "btn-empty-create-agent";
  const shell = dom.document.createElement("button"); shell.id = "btn-empty-open-shell";
  terminalView.append(agent, shell);

  const status = dom.document.createElement("p"); status.id = "terminal-empty-status";
  element.append(welcome, terminalView, status);
  dom.document.body.append(element);
  const onOpenProject = vi.fn(async () => ({ ok: true }));
  const onCreateAgent = vi.fn(async () => ({ ok: true }));
  const onOpenShell = vi.fn(async () => ({ ok: true }));
  view = createTerminalEmpty({
    element: element as unknown as HTMLElement,
    onOpenProject,
    onCreateAgent,
    onOpenShell,
  });
  return { element, welcome, terminalView, openProject, agent, shell, status, onOpenProject, onCreateAgent, onOpenShell };
}

describe("terminal empty state", () => {
  it("shows and hides without actions or moving focus", () => {
    const h = harness(); h.agent.focus();
    view.sync("no-terminal"); expect(h.element.hidden).toBe(false);
    expect(h.welcome.hidden).toBe(true); expect(h.terminalView.hidden).toBe(false);
    view.sync("hidden"); expect(h.element.hidden).toBe(true);
    expect(h.welcome.hidden).toBe(true); expect(h.terminalView.hidden).toBe(true);
    expect(dom.document.activeElement).toBe(h.agent);
    expect(h.onOpenProject).not.toHaveBeenCalled();
    expect(h.onCreateAgent).not.toHaveBeenCalled();
    expect(h.onOpenShell).not.toHaveBeenCalled();
    h.agent.click(); h.openProject.click();
    expect(h.onCreateAgent).not.toHaveBeenCalled();
    expect(h.onOpenProject).not.toHaveBeenCalled();
  });

  it("shows the Selt welcome placeholder when no project is open and ignores hidden terminal actions", async () => {
    const h = harness();
    view.sync("no-project");
    expect(h.element.hidden).toBe(false);
    expect(h.element.getAttribute("aria-label")).toBe("Open a project");
    expect(h.welcome.hidden).toBe(false);
    expect(h.terminalView.hidden).toBe(true);
    expect(h.openProject.hidden).toBe(false);
    expect(h.agent.hidden).toBe(true);
    expect(h.shell.hidden).toBe(true);

    h.agent.click(); h.shell.click();
    expect(h.onCreateAgent).not.toHaveBeenCalled();
    expect(h.onOpenShell).not.toHaveBeenCalled();

    let resolve!: (result: { ok: boolean }) => void;
    h.onOpenProject.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    h.openProject.click(); h.openProject.click();
    expect(h.onOpenProject).toHaveBeenCalledTimes(1);
    expect(h.openProject.disabled).toBe(true);
    expect(h.status.textContent).toBe("Opening project…");
    resolve({ ok: true }); await Promise.resolve();
    expect(h.openProject.disabled).toBe(false);
    expect(h.status.textContent).toBe("");

    h.onOpenProject.mockRejectedValueOnce(new Error("Dialog blocked"));
    h.openProject.click(); await Promise.resolve();
    expect(h.status.textContent).toBe("Dialog blocked");

    view.sync("no-terminal");
    expect(h.status.textContent).toBe("");
    expect(h.welcome.hidden).toBe(true);
    expect(h.terminalView.hidden).toBe(false);
    expect(h.openProject.hidden).toBe(true);
    expect(h.agent.hidden).toBe(false);
    expect(h.shell.hidden).toBe(false);
  });

  it("calls only the explicit terminal action", async () => {
    const h = harness(); view.sync("no-terminal");
    h.openProject.click();
    expect(h.onOpenProject).not.toHaveBeenCalled();
    h.agent.click(); await Promise.resolve();
    expect(h.onCreateAgent).toHaveBeenCalledTimes(1); expect(h.onOpenShell).not.toHaveBeenCalled();
    h.shell.click(); await Promise.resolve();
    expect(h.onOpenShell).toHaveBeenCalledTimes(1);
    expect(h.status.textContent).toBe(""); expect(h.element.getAttribute("aria-busy")).toBe("false");
  });

  it("coalesces all buttons until the pending callback settles", async () => {
    const h = harness(); view.sync("no-terminal");
    let resolve!: (result: { ok: boolean }) => void;
    h.onCreateAgent.mockImplementation(() => new Promise((done) => { resolve = done; }));
    h.agent.click(); h.agent.click(); h.shell.click();
    expect(h.onCreateAgent).toHaveBeenCalledTimes(1); expect(h.onOpenShell).not.toHaveBeenCalled();
    expect(h.openProject.disabled).toBe(true); expect(h.agent.disabled).toBe(true); expect(h.shell.disabled).toBe(true);
    expect(h.element.getAttribute("aria-busy")).toBe("true"); expect(h.status.textContent).toBe("Creating agent…");
    resolve({ ok: true }); await Promise.resolve();
    expect(h.openProject.disabled).toBe(false); expect(h.agent.disabled).toBe(false); expect(h.shell.disabled).toBe(false);
  });

  it("shows refusal and rejection and permits retry", async () => {
    const h = harness(); view.sync("no-terminal");
    h.onOpenShell.mockResolvedValueOnce({ ok: false });
    h.shell.click(); await Promise.resolve();
    expect(h.status.textContent).toBe("Terminal was not created. Try again.");
    h.onOpenShell.mockRejectedValueOnce(new Error("Shell unavailable"));
    h.shell.click(); await Promise.resolve();
    expect(h.status.textContent).toBe("Shell unavailable"); expect(h.shell.disabled).toBe(false);
    h.shell.click(); await Promise.resolve();
    expect(h.onOpenShell).toHaveBeenCalledTimes(3); expect(h.status.textContent).toBe("");
  });

  it("removes listeners and ignores late callback results after dispose", async () => {
    const h = harness(); view.sync("no-terminal");
    h.agent.click(); view.dispose(); view.dispose(); await Promise.resolve();
    h.openProject.click(); h.agent.click(); h.shell.click(); view.sync("hidden");
    expect(h.onOpenProject).not.toHaveBeenCalled();
    expect(h.onCreateAgent).toHaveBeenCalledTimes(1); expect(h.onOpenShell).not.toHaveBeenCalled();
    expect(h.element.hidden).toBe(false); expect(h.status.textContent).toBe("Creating agent…");
  });
});
