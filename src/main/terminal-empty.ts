type CreateResult = { ok: boolean; error?: string };

export type TerminalEmptyMode = "hidden" | "no-project" | "no-terminal";

/** Display and explicit actions only; the parent owns when this state is visible. */
export function createTerminalEmpty(bindings: {
  element: HTMLElement;
  onOpenProject(): Promise<CreateResult>;
  onCreateAgent(): Promise<CreateResult>;
  onOpenShell(): Promise<CreateResult>;
}): { sync(mode: TerminalEmptyMode): void; dispose(): void } {
  const { element } = bindings;
  const welcome = element.querySelector<HTMLElement>("#terminal-empty-welcome")!;
  const terminalView = element.querySelector<HTMLElement>("#terminal-empty-terminal")!;
  const openProject = element.querySelector<HTMLButtonElement>("#btn-empty-open-project")!;
  const agent = element.querySelector<HTMLButtonElement>("#btn-empty-create-agent")!;
  const shell = element.querySelector<HTMLButtonElement>("#btn-empty-open-shell")!;
  const status = element.querySelector<HTMLElement>("#terminal-empty-status")!;
  let mode: TerminalEmptyMode = "hidden";
  let pending = false;
  let disposed = false;

  async function run(action: () => Promise<CreateResult>, busy: string, fallbackError: string): Promise<void> {
    if (disposed || pending || element.hidden) return;
    pending = true;
    openProject.disabled = agent.disabled = shell.disabled = true;
    element.setAttribute("aria-busy", "true");
    status.textContent = busy;
    try {
      const result = await action();
      if (!disposed) status.textContent = result.ok ? "" : result.error || fallbackError;
    } catch (error) {
      if (!disposed) status.textContent = error instanceof Error ? error.message : fallbackError;
    } finally {
      pending = false;
      if (!disposed) {
        openProject.disabled = agent.disabled = shell.disabled = false;
        element.setAttribute("aria-busy", "false");
      }
    }
  }

  const onOpenProject = (): void => {
    if (openProject.hidden) return;
    void run(bindings.onOpenProject, "Opening project…", "Project was not opened. Try again.");
  };
  const onAgent = (): void => {
    if (agent.hidden) return;
    void run(bindings.onCreateAgent, "Creating agent…", "Terminal was not created. Try again.");
  };
  const onShell = (): void => {
    if (shell.hidden) return;
    void run(bindings.onOpenShell, "Opening shell…", "Terminal was not created. Try again.");
  };

  openProject.addEventListener("click", onOpenProject);
  agent.addEventListener("click", onAgent);
  shell.addEventListener("click", onShell);

  return {
    sync: (next) => {
      if (disposed) return;
      const changed = mode !== next;
      mode = next;
      if (next === "hidden") {
        element.hidden = true;
        welcome.hidden = true;
        terminalView.hidden = true;
      } else if (next === "no-project") {
        element.hidden = false;
        element.setAttribute("aria-label", "Open a project");
        welcome.hidden = false;
        terminalView.hidden = true;
        openProject.hidden = false;
        agent.hidden = true;
        shell.hidden = true;
      } else {
        element.hidden = false;
        element.setAttribute("aria-label", "Start a terminal");
        welcome.hidden = true;
        terminalView.hidden = false;
        openProject.hidden = true;
        agent.hidden = false;
        shell.hidden = false;
      }
      if (changed && !pending) status.textContent = "";
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      openProject.removeEventListener("click", onOpenProject);
      agent.removeEventListener("click", onAgent);
      shell.removeEventListener("click", onShell);
    },
  };
}
