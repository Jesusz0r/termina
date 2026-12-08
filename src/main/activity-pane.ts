/**
 * Activity pane: plan board and modified-files panels with their IPC.
 * Owns plan/modified rendering, review marks, dispatch/clear/accept bindings,
 * and plan/modified pushes. Main wires pane callbacks and explorer, review,
 * handoff, and tab-badge effects; all activity state lives here.
 */
import { showConfirm, toast } from "../components/modals";
import { asKnownState, KNOWN_FILE_STATUSES, KNOWN_PLAN_STATES } from "../known-state";
import type { ModifiedFile, PlanTask, RecentModel } from "../../shared/types";

interface ActivityPaneState {
  instanceId: string;
  projectId: string | null;
  workspaceId: string;
  model?: string | null;
  modified: ModifiedFile[];
  accepted: Map<string, number>;
  reverted: Set<string>;
  plan: PlanTask[];
  planLoaded: boolean;
  planLoadAttempts: number;
  planVersion: number;
}

interface ActivityPaneElements {
  planPanel: HTMLElement;
  planList: HTMLElement;
  planCount: HTMLElement;
  btnDispatch: HTMLButtonElement;
  btnPlanGithub?: HTMLButtonElement | null;
  modifiedList: HTMLElement;
  modifiedPanel: HTMLElement;
  modifiedCount: HTMLElement;
  btnClearModified: HTMLButtonElement;
  btnAcceptAll: HTMLButtonElement;
}

interface ActivityPaneBindings<TPane extends ActivityPaneState> {
  elements: ActivityPaneElements;
  getActivePane(): TPane | undefined;
  getActivePaneId(): string | null;
  getPaneById(id: string): TPane | undefined;
  getAllPanes(): Iterable<TPane>;
  onPlanContent(has: boolean, count: number): void;
  onModifiedContent(has: boolean, count: number): void;
  onReviewChanged(pane: TPane): void;
  onModifiedListChanged(pane: TPane): void;
  onShowWorker(workerId: string): void;
  openReview(pane: TPane, path: string, relPath: string): void;
  onImportGithub?(): void;
  getRecentModels?(): RecentModel[];
  getLiveModels?(ownerId: string, projectId: string | null): string[];
}

export function createActivityPane<TPane extends ActivityPaneState>(
  bindings: ActivityPaneBindings<TPane>,
): {
  renderPlan(pane: TPane): void;
  focusTask(pane: TPane, taskText: string): void;
  renderModified(pane: TPane): void;
  pruneReviewMarks(pane: TPane): void;
  dropStaleAcceptMarks(path: string): void;
  clear(): void;
  dispose(): void;
} {
  const { elements } = bindings;
  let planRenderedPaneId: string | null = null;
  let modifiedRenderedPaneId: string | null = null;
  const modelOverrides = new Map<string, string>();
  let pendingPlanFocus: { pane: TPane; taskText: string } | null = null;

  function focusTask(pane: TPane, taskText: string): void {
    if (bindings.getActivePane() !== pane) return;
    pendingPlanFocus = { pane, taskText };
    renderPlan(pane);
  }

  function overrideKey(instanceId: string, taskText: string): string {
    return `${instanceId}\0${taskText}`;
  }

  function selectedDispatchModel(pane: TPane, task: PlanTask): string {
    return modelOverrides.get(overrideKey(pane.instanceId, task.text)) ?? task.model ?? "inherit";
  }

  function pruneModelOverrides(pane: TPane): void {
    const prefix = `${pane.instanceId}\0`;
    const live = new Set(pane.plan.map((task) => overrideKey(pane.instanceId, task.text)));
    for (const key of [...modelOverrides.keys()]) {
      if (!key.startsWith(prefix) || live.has(key)) continue;
      modelOverrides.delete(key);
    }
  }

  function appendModelChip(li: HTMLLIElement, pane: TPane, task: PlanTask): void {
    const select = document.createElement("select");
    select.className = "plan-model";
    select.title = "worker model";
    select.setAttribute("aria-label", "worker model");
    const inherit = pane.model?.trim() || null;
    const inheritOpt = document.createElement("option");
    inheritOpt.value = "inherit";
    inheritOpt.textContent = inherit ? `Inherit (${inherit})` : "Inherit";
    select.appendChild(inheritOpt);
    const seen = new Set<string>(["inherit"]);
    const addPin = (value: string | null | undefined): void => {
      const id = value?.trim() ?? "";
      if (!id || seen.has(id)) return;
      seen.add(id);
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = id;
      select.appendChild(opt);
    };
    addPin(task.model);
    for (const row of bindings.getRecentModels?.() ?? []) addPin(`${row.provider}/${row.model}`);
    for (const id of bindings.getLiveModels?.(pane.instanceId, pane.projectId) ?? []) addPin(id);
    const selected = selectedDispatchModel(pane, task);
    addPin(selected === "inherit" ? "" : selected);
    select.value = selected;
    select.addEventListener("click", (e) => e.stopPropagation());
    select.addEventListener("mousedown", (e) => e.stopPropagation());
    select.addEventListener("change", (e) => {
      e.stopPropagation();
      modelOverrides.set(overrideKey(pane.instanceId, task.text), select.value.trim() || "inherit");
    });
    li.appendChild(select);
  }

  function dispatchTask(pane: TPane, task: PlanTask): void {
    void window.termina.dispatchRun(pane.instanceId, task.text, selectedDispatchModel(pane, task)).then((res) => {
      if (!res.ok) toast(res.error ?? "dispatch failed", "warning");
    }).catch((err) => toast(`dispatch failed: ${(err as Error).message}`, "warning"));
  }

  /** Plan Board: the current run's tasks with live progress. */
  function renderPlan(pane: TPane): void {
    if (!pane.planLoaded) {
      pane.planLoaded = true;
      const versionAtStart = pane.planVersion;
      void window.termina.getPlan(pane.instanceId).then((tasks) => {
        const p = bindings.getPaneById(pane.instanceId);
        if (!p) return;
        if (p.planVersion !== versionAtStart) return; // a push won the race
        p.plan = tasks;
        p.planLoadAttempts = 0;
        if (bindings.getActivePaneId() === pane.instanceId) renderPlan(p);
      }).catch((err) => {
        const p = bindings.getPaneById(pane.instanceId);
        if (!p || p.planVersion !== versionAtStart) return;
        p.planLoaded = false;
        p.planLoadAttempts++;
        if (p.planLoadAttempts < 3) {
          const delay = 250 * (2 ** (p.planLoadAttempts - 1));
          setTimeout(() => {
            const current = bindings.getPaneById(p.instanceId);
            if (current === p && current.planVersion === versionAtStart && bindings.getActivePaneId() === current.instanceId) {
              renderPlan(current);
            }
          }, delay);
          return;
        }
        toast(`could not load plan: ${(err as Error).message}`, "error");
      });
    }
    elements.planCount.textContent = pane.plan.length ? `(${pane.plan.length})` : "";
    pruneModelOverrides(pane);
    const activeControl = document.activeElement;
    const focusedRow = planRenderedPaneId === pane.instanceId && activeControl && elements.planList.contains(activeControl)
      ? activeControl.closest<HTMLElement>(".plan-task") : null;
    const focusTaskText = pendingPlanFocus?.pane === pane ? pendingPlanFocus.taskText
      : !pendingPlanFocus ? focusedRow?.dataset.taskText : undefined;
    const focusModel = !pendingPlanFocus && activeControl?.classList.contains("plan-model");
    planRenderedPaneId = pane.instanceId;
    elements.planList.replaceChildren();
    for (const task of pane.plan) {
      const li = document.createElement("li");
      li.dataset.taskText = task.text;
      const state = asKnownState(task.state, KNOWN_PLAN_STATES);
      li.className = `plan-task state-${state}`;
      const mark = document.createElement("span");
      mark.className = "plan-mark";
      mark.textContent = state === "done" ? "✓" : state === "active" ? "◐" : state === "pending" ? "○" : "?";
      const text = document.createElement("span");
      text.className = "plan-text";
      text.textContent = task.text;
      li.append(mark, text);
      if (task.source?.kind === "github") {
        const badge = document.createElement("span");
        badge.className = "plan-meta plan-source-badge";
        badge.textContent = task.source.ref;
        badge.title = task.source.url;
        li.appendChild(badge);
      }
      if (task.workerId || (task.claimed && task.claimed.length > 0)) {
        const meta = document.createElement("span");
        meta.className = "plan-meta";
        const claim = (task.claimed ?? task.paths).join(", ");
        const status = task.state === "done" ? "settled" : task.workerId ?? "dispatch";
        meta.textContent = claim ? `${status} · ${claim}` : status;
        li.appendChild(meta);
      }
      if (task.dispatchResult) {
        const result = document.createElement("span");
        result.className = "plan-meta plan-dispatch-result";
        result.textContent = `last ${task.dispatchResult.outcome} · ${task.dispatchResult.workerId}`;
        result.title = "The last attempt's changes remain in the owner's review";
        li.appendChild(result);
      }
      if (task.state !== "done") {
        li.classList.add("dispatchable");
        li.title = task.workerId ? "show dispatch worker" : task.dispatchResult ? "retry this task" : "dispatch this task";
        if (!task.workerId) appendModelChip(li, pane, task);
        li.addEventListener("click", (e) => {
          e.stopPropagation();
          if ((e.target as HTMLElement | null)?.closest?.(".plan-model")) return;
          activateTask();
        });
        const activateTask = (): void => {
          if (bindings.getActivePane() !== pane || bindings.getPaneById(pane.instanceId) !== pane || !pane.plan.includes(task)) return;
          if (task.workerId) bindings.onShowWorker(task.workerId);
          else dispatchTask(pane, task);
        };
        const action = document.createElement("button");
        action.type = "button";
        action.className = "plan-task-action";
        action.textContent = task.workerId ? "Show worker" : task.dispatchResult ? "Retry task" : "Dispatch task";
        action.setAttribute("aria-label", `${action.textContent}: ${task.text}`);
        action.addEventListener("click", (event) => { event.stopPropagation(); activateTask(); });
        li.appendChild(action);
      }
      elements.planList.appendChild(li);
      if (focusTaskText === task.text) {
        if (pendingPlanFocus?.pane === pane && pendingPlanFocus.taskText === task.text) pendingPlanFocus = null;
        const target = (focusModel ? li.querySelector<HTMLElement>(".plan-model") : null)
          ?? li.querySelector<HTMLElement>(".plan-task-action") ?? li;
        if (target === li) li.tabIndex = -1;
        target.scrollIntoView({ block: "nearest" });
        target.focus();
      }
    }
    elements.planPanel.classList.toggle("collapsed", pane.plan.length === 0);
    bindings.onPlanContent(pane.plan.length > 0, pane.plan.length);
    // Dispatch is possible when the plan has tasks. The button label shows
    // whether a dispatch is running (main re-sends the plan on settle).
    elements.btnDispatch.hidden = pane.plan.length === 0;
  }

  /** Drop review marks for paths main no longer lists. Clear (and any list
   *  replacement) forgets review state; without pruning, a re-added path would
   *  resurrect a stale ✓ from an earlier review. */
  function pruneReviewMarks(pane: TPane): void {
    const live = new Set(pane.modified.map((f) => f.path));
    for (const path of pane.accepted.keys()) {
      if (!live.has(path)) pane.accepted.delete(path);
    }
    for (const path of pane.reverted) {
      if (!live.has(path)) pane.reverted.delete(path);
    }
  }

  /** A disk change invalidates every accept mark on that file: the ✓ reviewed
   *  the bytes it no longer has. Paths are absolute, so no two panes can mean
   *  different files by the same key. */
  function dropStaleAcceptMarks(path: string): void {
    for (const pane of bindings.getAllPanes()) {
      if (!pane.accepted.delete(path)) continue;
      if (pane.instanceId === bindings.getActivePaneId()) {
        renderModified(pane);
        bindings.onReviewChanged(pane);
      }
    }
  }

  function renderModified(pane: TPane): void {
    elements.modifiedCount.textContent = pane.modified.length ? `(${pane.modified.length})` : "";
    if (modifiedRenderedPaneId !== pane.instanceId) {
      elements.modifiedList.replaceChildren();
      modifiedRenderedPaneId = pane.instanceId;
    }
    const existing = new Map<string, HTMLLIElement>();
    for (const row of elements.modifiedList.querySelectorAll<HTMLLIElement>("li[data-path]")) {
      const path = row.dataset.path;
      if (path) existing.set(path, row);
    }
    const seen = new Set<string>();
    for (const f of pane.modified) {
      const current = existing.get(f.path);
      const isNew = !current;
      const li = current ?? document.createElement("li");
      li.dataset.path = f.path;
      li.dataset.relPath = f.relPath;
      let badge = li.querySelector<HTMLElement>(".status-badge");
      let path = li.querySelector<HTMLElement>(".path");
      if (!badge || !path) {
        li.replaceChildren();
        badge = document.createElement("span");
        path = document.createElement("span");
        badge.className = "status-badge";
        path.className = "path";
        li.append(badge, path);
      }
      const status = asKnownState(f.status, KNOWN_FILE_STATUSES);
      badge.className = `status-badge ${status}`;
      badge.textContent = status === "created" ? "A" : status === "deleted" ? "D" : status === "modified" ? "M" : "?";
      path.textContent = f.relPath;
      path.title = f.path;
      for (const mark of li.querySelectorAll(".review-mark")) mark.remove();
      if (isNew) {
        li.addEventListener("click", () => {
          // The modified list is the review surface: clicking opens the diff.
          const projectId = pane.projectId;
          const workspaceId = pane.workspaceId;
          if (!projectId || !workspaceId) return;
          bindings.openReview(pane, li.dataset.path ?? f.path, li.dataset.relPath ?? f.relPath);
        });
      }
      const reviewedAt = pane.accepted.get(f.path);
      if (reviewedAt !== undefined) {
        const mark = document.createElement("span");
        mark.className = "review-mark accepted";
        mark.textContent = "✓";
        mark.title = `Reviewed ${new Date(reviewedAt).toLocaleString()}`;
        li.appendChild(mark);
      } else if (pane.reverted.has(f.path)) {
        const mark = document.createElement("span");
        mark.className = "review-mark reverted";
        mark.textContent = "↩";
        li.appendChild(mark);
      }
      elements.modifiedList.appendChild(li);
      seen.add(f.path);
    }
    for (const [path, row] of existing) {
      if (!seen.has(path)) row.remove();
    }
    elements.modifiedPanel.classList.toggle("collapsed", pane.modified.length === 0);
    bindings.onModifiedContent(pane.modified.length > 0, pane.modified.length);
  }

  function clear(): void {
    pendingPlanFocus = null;
    planRenderedPaneId = null;
    elements.planList.replaceChildren();
    elements.planPanel.classList.add("collapsed");
    elements.modifiedList.replaceChildren();
    modifiedRenderedPaneId = null;
    elements.modifiedPanel.classList.add("collapsed");
    elements.btnDispatch.hidden = true;
    bindings.onPlanContent(false, 0);
    bindings.onModifiedContent(false, 0);
  }

  const onClearModified = (e: MouseEvent): void => {
    e.stopPropagation();
    const pane = bindings.getActivePane();
    if (!pane) return;
    // Ask first: Clear sits next to Accept all, and there is no undo.
    void showConfirm(
      "Clear review list?",
      "Your files remain changed on disk, but Termina will stop tracking them in this run.",
    ).then((r) => {
      if (!r.confirmed) return;
      // Main owns the list: clear it there or the next push resurrects it.
      void window.termina.clearModified(pane.instanceId).then((res) => {
        if (!res.ok) toast(res.error ?? "could not clear the list", "warning");
      }).catch((err) => toast(`could not clear the list: ${(err as Error).message}`, "warning"));
    });
  };

  const onAcceptAll = (e: MouseEvent): void => {
    e.stopPropagation();
    const pane = bindings.getActivePane();
    if (!pane || pane.modified.length === 0) return;
    // Accept every file: the list becomes the approved changes for a commit.
    const reviewedAt = Date.now();
    for (const f of pane.modified) {
      pane.accepted.set(f.path, reviewedAt);
      pane.reverted.delete(f.path);
    }
    renderModified(pane);
    bindings.onReviewChanged(pane);
    // No toast: the ✓ marks on the rows are the confirmation.
  };

  const onModifiedHeader = (): void => {
    elements.modifiedPanel.classList.toggle("collapsed");
  };

  const onPlanHeader = (e: Event): void => {
    if ((e.target as HTMLElement).closest("#btn-dispatch, #btn-plan-github")) return;
    elements.planPanel.classList.toggle("collapsed");
  };

  const onImportGithub = (): void => {
    bindings.onImportGithub?.();
  };

  const onDispatch = (): void => {
    const pane = bindings.getActivePane();
    if (!pane) return;
    const pending = pane.plan.filter((task) => task.state !== "done" && !task.workerId && task.paths.length > 0);
    if (pending.length === 0) {
      void window.termina.dispatchRun(pane.instanceId).then((res) => {
        if (!res.ok) toast(res.error ?? "dispatch failed", "warning");
      }).catch((err) => toast(`dispatch failed: ${(err as Error).message}`, "warning"));
      return;
    }
    void (async () => {
      for (const task of pending) {
        try {
          const res = await window.termina.dispatchRun(pane.instanceId, task.text, selectedDispatchModel(pane, task));
          if (!res.ok) {
            const err = res.error ?? "dispatch failed";
            if (err.includes("already dispatched") || err.includes("overlaps")) continue;
            toast(err, "warning");
            return;
          }
        } catch (err) {
          toast(`dispatch failed: ${(err as Error).message}`, "warning");
          return;
        }
      }
    })();
  };

  elements.btnClearModified.addEventListener("click", onClearModified);
  elements.btnAcceptAll.addEventListener("click", onAcceptAll);
  const modifiedHeader = elements.modifiedPanel.querySelector(".panel-header");
  const planHeader = elements.planPanel.querySelector(".panel-header");
  modifiedHeader?.addEventListener("click", onModifiedHeader);
  planHeader?.addEventListener("click", onPlanHeader);
  elements.btnDispatch.addEventListener("click", onDispatch);
  elements.btnPlanGithub?.addEventListener("click", onImportGithub);

  const unsubs = [
    window.termina.onPlanUpdate(({ instanceId, tasks }) => {
      const pane = bindings.getPaneById(instanceId);
      if (!pane) return;
      pane.planVersion++;
      pane.plan = tasks;
      pane.planLoaded = true;
      pane.planLoadAttempts = 0;
      if (bindings.getActivePaneId() === instanceId) renderPlan(pane);
    }),
    window.termina.onModifiedList((p) => {
      const pane = bindings.getPaneById(p.instanceId);
      if (!pane) return;
      pane.modified = p.files;
      pruneReviewMarks(pane);
      if (bindings.getActivePaneId() === pane.instanceId) renderModified(pane);
      bindings.onModifiedListChanged(pane);
    }),
  ];

  function dispose(): void {
    pendingPlanFocus = null;
    elements.btnClearModified.removeEventListener("click", onClearModified);
    elements.btnAcceptAll.removeEventListener("click", onAcceptAll);
    modifiedHeader?.removeEventListener("click", onModifiedHeader);
    planHeader?.removeEventListener("click", onPlanHeader);
    elements.btnDispatch.removeEventListener("click", onDispatch);
    elements.btnPlanGithub?.removeEventListener("click", onImportGithub);
    for (const unsub of unsubs) unsub();
  }

  return { renderPlan, focusTask, renderModified, pruneReviewMarks, dropStaleAcceptMarks, clear, dispose };
}
