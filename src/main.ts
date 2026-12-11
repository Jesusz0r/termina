/**
 * Renderer entry — terminal-first architecture.
 *
 * Left: multiple terminal panes, each running the real agent TUI in a pty.
 * Right: per-project Monaco editor + file explorer, live-synced via the watcher.
 * The agent's sidecar events drive auto-open and the modified list.
 */
import "./styles.css";
import "@xterm/xterm/css/xterm.css";
import { PtyView } from "./pty-view";
import { createTerminalEmpty } from "./main/terminal-empty";
import { createTerminalMenu } from "./main/terminal-menu";
import { activateProjectContext } from "./main/project-activation";
import { resolveFileNavigation } from "./main/file-navigation";
import { canonicalizePath } from "../shared/canonical-path";
import { createTimelinePane } from "./main/timeline-pane";
import { createRunForkFeedback } from "./main/run-fork-feedback";
import { createActivityPane } from "./main/activity-pane";
import { createChecksPanel } from "./main/checks-panel";
import { createAttentionView } from "./main/attention-view";
import { createProjectRail } from "./main/project-rail";
import { createPreferences, applyEditorPreferences, applyReviewPreferences } from "./main/preferences";
import { createLayout } from "./main/layout";
import { createTerminalFind } from "./main/terminal-find";
import { createTerminalDropZone } from "./main/terminal-drop-zone";
import { SessionSearch } from "./session-search";
import { QuickOpen } from "./quick-open";
import { ActivityTabs } from "./activity-tabs";
import { WorldlinesView } from "./worldlines";
import { Explorer } from "./components/explorer";
import { projectChangedPaths } from "./explorer-file";
import { showCommitMessageModal, showInput, showUnsavedConfirm, toast } from "./components/modals";
import { showGithubIntakeModal } from "./components/github-intake-modal";
import { decideUnsavedClose, unsavedCloseMessage } from "../shared/unsaved-close";
import { evictOldest } from "../shared/evict-oldest";
import { previewKind } from "../shared/preview-media";
import { showContextMenu, type ContextMenuItem } from "./components/context-menu";
import { applyEmptyStateShortcutHints, isMacPlatform, shortcutForEvent } from "./settings-shortcuts";
import { CommandDispatcher } from "./commands";
import { PtySequenceLedger } from "./pty-sequence-ledger";
import {
  applyInstanceSummary,
  applyProjectTestDetect,
  applyWorldlineHydration,
  applyWorldlineRemoval,
  beginWorldlineHydration,
  clearWorldlineProjectUi,
  handleWorldlineBusy,
  handleWorldlineInstances,
  projectTestCommandFromPanes,
  projectTestDetectPane,
  refreshWorldlineCandidateTest,
  resolvePaneTestCommand,
  updateWorldlinePaneTab,
  worldlineEventBelongsToProject,
} from "./worldline-project-state";
import { asKnownState, KNOWN_ACTIVITY_STATES, KNOWN_VERIFY_BADGE_STATES, presentBlockedLabel } from "./known-state";
import {
  activityCueCopy,
  activityCueIsWatching,
  forgetActivityCue,
  noteActivityCue,
} from "./activity-cue";
import { attachTabReorder } from "./main/tab-reorder";
import { CHALLENGE_PROFILES, isTuiOwnedShortcut, pathBasename } from "../shared/types";
import { normalizePreviewUrl, PreviewSuspensionCoordinator } from "../shared/web-preview";
import type { AgentActivityView, AppUpdateState, ChallengeProfile, CommandId, ExternalCli, FolderOpenedPayload, ModifiedFile, InstanceSummary, ProjectWorkspaceRef, UnsavedConfirmResult, RecorderState, VerifyInfo, TimelineEvent, TimelinePrefix, PlanTask, RunSummary, WorkSummaryAction, TerminalCloseResult, WebPreviewSendResult, WebPreviewState } from "../shared/types";

type EditorManagerInstance = import("./editor").EditorManager;
type ReviewViewInstance = import("./review").ReviewView;
type EditorModule = typeof import("./editor");
let editorModule: EditorModule | null = null;
let editorModulePromise: Promise<EditorModule> | null = null;
function ensureEditorModule(): Promise<EditorModule> {
  if (editorModule) return Promise.resolve(editorModule);
  editorModulePromise ??= import("./editor").then((module) => {
    editorModule = module;
    return module;
  });
  return editorModulePromise;
}
// Start the editor chunk while the rest of this module and preferences load.
// Boot still awaits the same promise; this catch only avoids an unhandled
// rejection if the import fails before that await is attached.
void ensureEditorModule().catch(() => undefined);

/** One open project tab: its editor view and its tab element. */
interface ProjectView {
  id: string;
  cwd: string;
  workspaceId: string;
  /** Selected work area, separate from the project's primary identity. */
  workspace: { id: string; root: string };
  editorMgr: EditorManagerInstance | null;
  editorEl: HTMLElement;
  tabsEl: HTMLElement;
  containerEl: HTMLElement;
  emptyEl: HTMLElement;
  needsLogin: boolean;
  activePaneId: string | null;
}

const projectViews = new Map<string, ProjectView>();
(window as unknown as Record<string, unknown>).__projectViews = projectViews;
/** Latest main-owned preview state, mirrored so open replies and pushes agree. */
const previewStates = new Map<string, WebPreviewState>();
/** previewId → owning project, for routing picked-element pushes. */
const previewProjects = new Map<string, string>();
let activeProjectId: string | null = null;
let activeProjectGeneration = 0;
/** Highest activation epoch observed from main; stale folder pushes are inert. */
let latestProjectActivationGeneration = 0;
/** Push and invoke reply share one synchronous context application. */
let appliedProjectFolder: FolderOpenedPayload | null = null;
const emptyTemplate = document.getElementById("editor-empty-template") as HTMLTemplateElement;
const rightPaneEl = document.getElementById("right-pane")!;
// The base editor fills the pane before any project tab exists (the
// no-project boot). Project views take over once a folder opens.
const baseEmptyEl = emptyTemplate.content.firstElementChild!.cloneNode(true) as HTMLElement;
applyEmptyStateShortcutHints(baseEmptyEl);
rightPaneEl.appendChild(baseEmptyEl);

let baseEditorInstance: EditorManagerInstance | null = null;
function getBaseEditor(): EditorManagerInstance {
  if (!baseEditorInstance) {
    if (!editorModule) throw new Error("editor module is not loaded");
    baseEditorInstance = new editorModule.EditorManager(
      document.getElementById("editor-container")!,
      document.getElementById("editor-tabs")!,
      baseEmptyEl,
    );
    baseEditorInstance.onConflict = (path) => {
      toast(`${pathBasename(path)} changed on disk — you have unsaved edits`, "warning");
    };
    applySharedEditorHooks(baseEditorInstance, null);
    baseEditorInstance.projectRootProvider = () => projectCwd;
    applyEditorPreferences(baseEditorInstance, prefs.current);
  }
  return baseEditorInstance;
}

// The e2e suites drive the active editor through this hook.
Object.defineProperty(window, "__editorMgr", {
  get: () => activeEditor(),
  configurable: true,
});
const projectBarEl = document.getElementById("project-bar")!;
const projectTabsEl = document.getElementById("project-tabs")!;
const btnNewProject = document.getElementById("btn-new-project") as HTMLButtonElement;
const projectRail = createProjectRail({
  container: projectBarEl,
  list: projectTabsEl,
  newProject: btnNewProject,
  onActivate: (projectId) => {
    void enterProject(projectId).catch((err) => {
      toast(`could not switch projects: ${(err as Error).message}`, "warning");
    });
  },
  onClose: (projectId) => {
    void window.selt.projectClose(projectId).then((res) => {
      if (res.ok) removeProjectView(projectId);
      else if (!res.cancelled) toast(res.error ?? "could not close the project", "warning");
    }).catch((err) => toast(`could not close the project: ${(err as Error).message}`, "warning"));
  },
  onReorder: (ids) => { void persistProjectOrder(ids); },
  onEmptyFocus: () => {
    terminalEmpty.sync("no-project");
    (document.getElementById("btn-empty-open-project") as HTMLButtonElement | null)?.focus();
  },
});
let projectOrderRequest = 0;

async function persistProjectOrder(ids: string[]): Promise<void> {
  const request = ++projectOrderRequest;
  try {
    const result = await window.selt.reorderProjects(ids);
    if (result.ok) return;
    toast("could not save project order: the open projects changed", "warning");
  } catch (err) {
    toast(`could not save project order: ${(err as Error).message}`, "warning");
  }
  try {
    const projects = await window.selt.projectList();
    if (request === projectOrderRequest) projectRail.setOrder(projects.map((project) => project.id));
  } catch {
    toast("could not reload project order", "warning");
  }
}

function createProjectView(project: { id: string; cwd: string; workspaceId: string; needsLogin?: boolean }): ProjectView {
  const existing = projectViews.get(project.id);
  if (existing) return existing;
  // The editor wrapper: its own tab bar, container, and empty state.
  const editorEl = document.createElement("div");
  editorEl.className = "project-editor";
  editorEl.dataset.project = project.id;
  const tabsEl = document.createElement("div");
  tabsEl.className = "editor-tabs";
  const chromeEl = document.createElement("div");
  chromeEl.className = "pane-chrome";
  chromeEl.appendChild(tabsEl);
  const containerEl = document.createElement("div");
  containerEl.className = "editor-container";
  const emptyEl = emptyTemplate.content.firstElementChild!.cloneNode(true) as HTMLElement;
  applyEmptyStateShortcutHints(emptyEl);
  editorEl.append(chromeEl, containerEl, emptyEl);
  editorEl.style.display = "none";
  rightPaneEl.insertBefore(editorEl, rightPaneEl.firstElementChild);

  projectRail.upsert(project);

  const view: ProjectView = {
    id: project.id,
    cwd: project.cwd,
    workspaceId: project.workspaceId,
    workspace: { id: project.workspaceId, root: project.cwd },
    editorMgr: null,
    editorEl,
    tabsEl,
    containerEl,
    emptyEl,
    needsLogin: project.needsLogin === true,
    activePaneId: null,
  };
  projectViews.set(project.id, view);
  return view;
}

/** Create Monaco only when a project becomes active or receives an open-file request. */
function ensureProjectEditor(view: ProjectView): EditorManagerInstance {
  if (view.editorMgr) return view.editorMgr;
  if (!editorModule) throw new Error("editor module is not loaded");
  const editorMgr = new editorModule.EditorManager(view.containerEl, view.tabsEl, view.emptyEl, true, view.needsLogin);
  editorMgr.onConflict = (path) => {
    toast(`${pathBasename(path)} changed on disk — you have unsaved edits`, "warning");
  };
  applySharedEditorHooks(editorMgr, view.id);
  editorMgr.projectRootProvider = () => view.workspace.root;
  editorMgr.ownerProvider = () => {
    const current = projectViews.get(view.id);
    return current ? { projectId: current.id, workspaceId: current.workspace.id } : null;
  };
  applyEditorPreferences(editorMgr, prefs.current);
  view.editorMgr = editorMgr;
  void editorMgr.restoreDrafts(view.id).catch((error) => {
    if (projectViews.get(view.id)?.editorMgr === editorMgr) toast(`could not recover editor drafts: ${(error as Error).message}`, "error");
  });
  return editorMgr;
}

/** The editor hooks shared by every project view (mine toggle, badges). */
function applySharedEditorHooks(editor: EditorManagerInstance, projectId: string | null): void {
  editor.onToggleMine = (path, owner) => {
    const mine = !editor.isMine(path);
    editor.setMine(path, mine);
    void window.selt.setMineFile(path, mine, owner).catch(() => {
      editor.setMine(path, !mine); // the main side failed: revert the mark
    });
  };
  editor.tabBadge = (path) => worldlinesView.labelOfPath(path);
  editor.onFileOpened = () => {
    if (projectId !== null && activeProjectId !== projectId) return;
    layout.revealEditor();
  };
  editor.onBecameEmpty = () => layout.collapseEditorIfIdle();
  editor.onCloseWebPreview = (previewId) => {
    previewStates.delete(previewId);
    previewProjects.delete(previewId);
    void window.selt.previewClose(previewId).catch(() => undefined);
  };
  editor.onSendWebPreviewSelection = (previewId, note) => sendPreviewSelection(previewId, note);
}

/** Remove a closed project's tab, editor view, and panes. */
function removeProjectView(projectId: string): void {
  const view = projectViews.get(projectId);
  if (!view) return;
  const editorToggle = document.getElementById("btn-min-editor");
  if (editorToggle && view.editorEl.contains(editorToggle)) placeEditorToggle(null);
  for (const [previewId, owner] of [...previewProjects]) {
    if (owner === projectId) {
      previewProjects.delete(previewId);
      previewStates.delete(previewId);
    }
  }
  view.editorMgr?.dispose();
  projectRail.remove(projectId);
  view.editorEl.remove();
  const projectIds = [...projectViews.keys()];
  const closingIndex = projectIds.indexOf(projectId);
  projectViews.delete(projectId);
  pendingToolTargets.delete(projectId);
  if (activeProjectId === projectId) {
    activeProjectId = null;
    const remaining = [...projectViews.keys()];
    const next = closingIndex > 0 ? (remaining[closingIndex - 1] ?? remaining[0]) : remaining[0];
    setActiveProject(next ?? null);
    hydrateWorldlines(next ?? null);
  }
  for (const pane of [...panes.values()]) {
    if (pane.projectId === projectId) disposePane(pane);
  }
  if (!activeProjectId) {
    projectTerminalTarget = null;
    activateProjectPane();
  }
}

/** The active project's editor manager (the tab in front). */
function activeEditor(): EditorManagerInstance {
  const view = activeProjectId ? projectViews.get(activeProjectId) : null;
  // Never open files in a hidden project editor. The first map entry can
  // be display:none while the base pane is what the user sees.
  return view ? ensureProjectEditor(view) : getBaseEditor();
}

function placeEditorToggle(projectId: string | null): void {
  const buttons = ["btn-open-preview", "btn-min-editor"]
    .map((id) => document.getElementById(id))
    .filter((button): button is HTMLButtonElement => button instanceof HTMLButtonElement);
  if (buttons.length === 0) return;
  const target = projectId === null
    ? document.getElementById("editor-chrome")
    : projectViews.get(projectId)?.editorEl.querySelector(".pane-chrome");
  if (!target) return;
  for (const button of buttons) target.appendChild(button);
}

function enterProject(projectId: string): Promise<boolean> {
  attentionView.cancelNavigation();
  layout.revealTerminal();
  return activateProject(projectId, "entry");
}

function activateProject(projectId: string, intent: "entry" | "context"): Promise<boolean> {
  return activateProjectContext(projectId, {
    request: (id) => window.selt.projectActivate(id, intent),
    prepareRenderer: ensureEditorModule,
    applyFolder: applyFolderOpened,
    hasProject: (id) => projectViews.has(id),
    isCurrent: (folder) => activeProjectId === folder.projectId
      && latestProjectActivationGeneration === folder.activationGeneration
      && appliedProjectFolder?.activationGeneration === folder.activationGeneration,
  });
}

function setActiveProject(projectId: string | null): void {
  const view = projectId ? projectViews.get(projectId) : undefined;
  const nextId = view ? projectId : null;
  // Only file and content results are project-relative. Global work navigation
  // must remain current while its own project activation completes.
  if (nextId !== activeProjectId) {
    quickOpen.onProjectChange();
    sessionSearch.close();
  }
  activeProjectId = nextId;
  if (view && editorModule) ensureProjectEditor(view);
  activeProjectGeneration++;
  const baseChrome = document.getElementById("editor-chrome")!;
  const baseContainer = document.getElementById("editor-container")!;
  const noProject = !view;
  baseChrome.style.display = noProject ? "" : "none";
  baseContainer.style.display = noProject ? "" : "none";
  // The base overlay sits on #right-pane. Hide it while a project view is shown.
  if (!noProject) {
    baseEditorInstance?.setProjectOpen(true);
    baseEmptyEl.hidden = true;
  } else if (editorModule) {
    getBaseEditor().setProjectOpen(false);
  }
  for (const item of projectViews.values()) {
    const active = item.id === activeProjectId;
    item.editorEl.style.display = active ? "" : "none";
    // One native preview view is global: background projects must hide it,
    // and the active project re-measures its visible tab.
    if (item.editorMgr) {
      if (active) {
        // A switch while an overlay is open must carry the suspension state
        // to the newly displayed editor, not just re-measure it.
        item.editorMgr.setWebPreviewSuspended(previewSuspension.isSuspended);
        item.editorMgr.syncWebPreviewBounds();
      } else {
        item.editorMgr.hideWebPreviewView();
      }
    }
  }
  projectRail.setActive(activeProjectId);
  syncProjectPanelControls(!noProject);
  if (noProject) {
    layout.setExplorerMinimized(true);
    layout.revealTerminal();
  }
  topbarProjectName.textContent = view ? (pathBasename(view.cwd) || view.cwd) : "Selt";
  paintTopbarProjectMeta(view);
  void refreshTopbarBranch(view?.id ?? null);
  topbarProjectPill.title = view ? view.cwd : "No project open";
  placeEditorToggle(activeProjectId);
  syncPaneVisibility();
  syncExplorerChanged();
  layout.syncEditorMinimizedForProject();
  drainPendingToolTargets(activeProjectId);
  layout.fitPanes();
  timelinePane.invalidateJumps();
  updateEditorLock();
}

/** Open queued agent auto-opens for a project that just became active. */
function drainPendingToolTargets(projectId: string | null): void {
  if (!projectId) return;
  const queued = pendingToolTargets.get(projectId);
  if (!queued || queued.length === 0) return;
  pendingToolTargets.delete(projectId);
  if (!prefs.current.autoOpenAgentFiles) return;
  const view = projectViews.get(projectId);
  if (!view) return;
  for (const target of queued) {
    if (view.workspace.id !== target.workspaceId) continue;
    const owner: ProjectWorkspaceRef = { projectId, workspaceId: target.workspaceId };
    void ensureProjectEditor(view).openFile(target.path, { preview: true, owner }).catch((err) => {
      toast(`could not open ${pathBasename(target.path)}: ${(err as Error).message}`, "error");
    });
  }
}

/** Show only the active project's terminals. Other project panes stay alive. */
function syncPaneVisibility(): void {
  for (const pane of panes.values()) {
    const on = pane.projectId === activeProjectId;
    const visible = on && pane.instanceId === activeId;
    pane.tabEl.style.display = on ? "" : "none";
    pane.container.style.visibility = visible ? "" : "hidden";
    pane.container.inert = !visible;
    pane.view.setVisible(visible);
  }
}

/** Display only the main-admitted target, including when folder and roster arrive out of order. */
function activateProjectPane(): void {
  const pane = projectTerminalTarget ? panes.get(projectTerminalTarget.id) : undefined;
  const view = activeProjectId ? projectViews.get(activeProjectId) : undefined;
  if (pane && pane.projectId === activeProjectId && pane.generation === projectTerminalTarget!.generation
    && pane.workspaceId === view?.workspace.id) showPane(pane);
  else {
    activeId = null;
    syncPaneVisibility();
    renderChrome();
  }
}

let reviewView: ReviewViewInstance | null = null;
let reviewModulePromise: Promise<typeof import("./review")> | null = null;
function ensureReviewView(): Promise<ReviewViewInstance> {
  if (reviewView) return Promise.resolve(reviewView);
  reviewModulePromise ??= import("./review");
  return reviewModulePromise.then(({ ReviewView }) => {
    if (reviewView) return reviewView;
    const view = new ReviewView();
    view.bind({
      onOpenFile: (path, owner) => {
        view.hide();
        void openFileSmart(path, false, owner);
      },
      onAccepted: (path) => {
        const pane = activeId ? panes.get(activeId) : undefined;
        if (!pane) return;
        pane.accepted.set(path, Date.now());
        pane.reverted.delete(path);
        activityPane.renderModified(pane);
        renderHandoff(pane);
      },
      onReverted: (path) => {
        const pane = activeId ? panes.get(activeId) : undefined;
        if (!pane) return;
        pane.reverted.add(path);
        pane.accepted.delete(path);
        activityPane.renderModified(pane);
      },
      onHidden: () => {
        setSuspensionReason("review", false);
        layout.collapseEditorIfIdle();
        syncActiveWebPreviewBounds();
      },
      onShown: () => {
        setSuspensionReason("review", true);
        layout.revealEditor();
      },
      onSuggestCommit: (terminalId) => void suggestAndOpenCommitModal(terminalId),
    });
    reviewView = view;
    applyReviewPreferences(view, prefs.current);
    return view;
  });
}
const explorer = new Explorer(document.getElementById("explorer")!);
const sessionSearch = new SessionSearch();
sessionSearch.bind({ onOpenFile: (path) => void openFileSmart(path, true).then(() => activeEditor().focusEditor()) });
(window as unknown as Record<string, unknown>).__sessionSearch = sessionSearch;
const quickOpen = new QuickOpen();

// ---- Mine (file ownership) ----
let mineRequestToken = 0;
function refreshMine(projectId: string | null = activeProjectId): void {
  if (!projectId) return;
  const view = projectViews.get(projectId);
  if (!view || !view.workspaceId) return;
  const owner: ProjectWorkspaceRef = { projectId, workspaceId: view.workspaceId };
  const requestToken = ++mineRequestToken;
  const requestedGeneration = activeProjectGeneration;
  const editor = ensureProjectEditor(view);
  editor.clearMine();
  void window.selt.getMineFiles(owner).then((paths) => {
    if (
      requestToken !== mineRequestToken ||
      requestedGeneration !== activeProjectGeneration ||
      activeProjectId !== projectId ||
      projectViews.get(projectId) !== view
    ) return;
    for (const p of paths) editor.setMine(p, true);
  }).catch((err) => {
    if (requestToken === mineRequestToken && requestedGeneration === activeProjectGeneration && activeProjectId === projectId) {
      toast(`could not load mine marks: ${(err as Error).message}`, "error");
    }
  });
}
(window as unknown as Record<string, unknown>).__refreshMine = refreshMine;
void refreshMine();
const explorerEl = document.getElementById("explorer")!;
explorer.bind({
  onOpenFile: (path, preview) => void openFileSmart(path, preview ?? true),
  onContentHit: (relPath, line, column) => openContentHit(relPath, line, column),
});

/** Jump to a content-search hit: open at the match, then take editor focus
 *  (a direct gesture, like a Quick Open pick). */
function openContentHit(relPath: string, line: number, column: number): void {
  void openFileSmart(relPath, true, undefined, line, column).then(() => activeEditor().focusEditor());
}

const leftPane = document.getElementById("left-pane")!;
const termTabsList = document.getElementById("terminal-tabs-list")!;
const termContainer = document.getElementById("terminal-container")!;
const btnNewTerminal = document.getElementById("btn-new-terminal") as HTMLButtonElement;
const btnVerify = document.getElementById("btn-verify") as HTMLButtonElement;
const verifyBadge = document.getElementById("verify-badge")!;
const statusCwd = document.getElementById("status-cwd")!;
const statusState = document.getElementById("status-state")!;
const statusUsage = document.getElementById("status-usage")!;
const topbarProjectPill = document.getElementById("topbar-project-pill")!;
const topbarProjectName = document.getElementById("topbar-project-name")!;
const topbarProjectMeta = document.getElementById("topbar-project-meta")!;
const branchByRoot = new Map<string, string | null>();
let branchReqSeq = 0;

function paintTopbarProjectMeta(view: ProjectView | undefined): void {
  if (!view) {
    topbarProjectMeta.textContent = "no project";
    topbarProjectMeta.title = "";
    topbarProjectMeta.hidden = false;
    return;
  }
  const isWorldline = view.workspace.root !== view.cwd;
  const cached = branchByRoot.get(view.workspace.root);
  if (isWorldline) {
    const label = cached ? `${cached} · ${pathBasename(view.workspace.root)}` : pathBasename(view.workspace.root);
    topbarProjectMeta.textContent = label;
    topbarProjectMeta.title = label;
    topbarProjectMeta.hidden = false;
  } else if (cached) {
    topbarProjectMeta.textContent = cached;
    topbarProjectMeta.title = cached;
    topbarProjectMeta.hidden = false;
  } else {
    topbarProjectMeta.textContent = "";
    topbarProjectMeta.title = "";
    topbarProjectMeta.hidden = true;
  }
}

function refreshTopbarBranch(projectId = activeProjectId): void {
  const view = projectId ? projectViews.get(projectId) : undefined;
  if (!view) return;
  const seq = ++branchReqSeq;
  const root = view.workspace.root;
  void window.selt.projectBranch(view.id).then((branch) => {
    branchByRoot.set(root, branch);
    if (seq !== branchReqSeq || activeProjectId !== view.id) return;
    paintTopbarProjectMeta(projectViews.get(view.id));
  }).catch(() => undefined);
}

window.addEventListener("focus", () => { refreshTopbarBranch(); });
window.setInterval(() => {
  if (!document.hidden && activeProjectId) refreshTopbarBranch();
}, 5000);
const btnTopbarExplorer = document.getElementById("btn-topbar-explorer") as HTMLButtonElement;
const btnTopbarEditor = document.getElementById("btn-topbar-editor") as HTMLButtonElement | null;
const btnMinExplorer = document.getElementById("btn-min-explorer") as HTMLButtonElement;
const btnMinTerminal = document.getElementById("btn-min-terminal") as HTMLButtonElement;
const btnMinEditor = document.getElementById("btn-min-editor") as HTMLButtonElement;
const btnOpenPreview = document.getElementById("btn-open-preview") as HTMLButtonElement | null;

function syncProjectPanelControls(hasProject: boolean): void {
  const hidden = !hasProject;
  btnNewTerminal.hidden = hidden;
  btnTopbarExplorer.hidden = hidden;
  if (btnTopbarEditor) btnTopbarEditor.hidden = hidden;
  btnMinExplorer.hidden = hidden;
  btnMinTerminal.hidden = hidden;
  btnMinEditor.hidden = hidden;
  if (btnOpenPreview) btnOpenPreview.hidden = hidden;
}
const btnAppUpdate = document.getElementById("btn-app-update") as HTMLButtonElement;
const modifiedList = document.getElementById("modified-list")!;
const modifiedPanel = document.getElementById("modified-panel")!;
const modifiedCount = document.getElementById("modified-count")!;
const btnClearModified = document.getElementById("btn-clear-modified") as HTMLButtonElement;
const btnAcceptAll = document.getElementById("btn-accept-all") as HTMLButtonElement;
const btnCopySubject = document.getElementById("btn-copy-subject") as HTMLButtonElement;
const btnOpenShell = document.getElementById("btn-open-shell") as HTMLButtonElement;
const planPanel = document.getElementById("plan-panel")!;
const planList = document.getElementById("plan-list")!;
const planCount = document.getElementById("plan-count")!;
const btnDispatch = document.getElementById("btn-dispatch") as HTMLButtonElement;
const btnPlanGithub = document.getElementById("btn-plan-github") as HTMLButtonElement;
const timelinePane = createTimelinePane({
  container: document.getElementById("timeline-strip")!,
  getActivePane: () => (activeId ? panes.get(activeId) : undefined),
  getActivePaneId: () => activeId,
  getPaneById: (id) => panes.get(id),
  getActiveProject: () => ({ id: activeProjectId, generation: activeProjectGeneration }),
  getEditor: () => activeEditor(),
  onContent: (has, count) => activityTabs.setContent("timeline", has, count),
  onAgentSettled: (pane) => {
    pane.runs = null;
    loadRuns(pane);
  },
  onTimelineCleared: (pane) => {
    pane.plan = [];
    pane.planVersion++;
    if (activeId === pane.instanceId) activityPane.renderPlan(pane);
  },
});
(window as unknown as Record<string, unknown>).__timelineView = timelinePane.view;
const activityPane = createActivityPane({
  elements: {
    planPanel,
    planList,
    planCount,
    btnDispatch,
    btnPlanGithub,
    modifiedList,
    modifiedPanel,
    modifiedCount,
    btnClearModified,
    btnAcceptAll,
  },
  getActivePane: () => (activeId ? panes.get(activeId) : undefined),
  getActivePaneId: () => activeId,
  getPaneById: (id) => panes.get(id),
  getAllPanes: () => panes.values(),
  onPlanContent: (has, count) => activityTabs.setContent("plan", has, count),
  onModifiedContent: (has, count) => activityTabs.setContent("modified", has, count),
  onReviewChanged: (pane) => renderHandoff(pane),
  onModifiedListChanged: (pane) => {
    if (pane.projectId === activeProjectId) syncExplorerChanged();
  },
  onShowWorker: (workerId) => activatePane(workerId),
  onImportGithub: () => commands.execute("import-github"),
  getRecentModels: () => prefs.current.recentModels,
  getLiveModels: (ownerId, projectId) => {
    const models: string[] = [];
    for (const pane of panes.values()) {
      if (pane.instanceId === ownerId || pane.type !== "agent" || !pane.model) continue;
      if (projectId && pane.projectId !== projectId) continue;
      if (!models.includes(pane.model)) models.push(pane.model);
    }
    return models;
  },
  openReview: (pane, path, relPath) => {
    const projectId = pane.projectId;
    const workspaceId = pane.workspaceId;
    if (!projectId || !workspaceId) return;
    const owner = { projectId, workspaceId };
    void ensureReviewView().then((view) => view.show(pane.instanceId, path, relPath, owner));
  },
});
const worldlinesView = new WorldlinesView(document.getElementById("worldline-panel")!);
const activityTabs = new ActivityTabs({
  bar: document.getElementById("activity-tabbar")!,
  closeButton: document.getElementById("btn-close-activity") as HTMLButtonElement,
  panels: {
    checks: document.getElementById("checks-panel")!,
    timeline: document.getElementById("timeline-strip")!,
    plan: planPanel,
    worldlines: document.getElementById("worldline-panel")!,
    modified: modifiedPanel,
  },
  counts: {
    checks: null,
    timeline: null,
    plan: planCount,
    worldlines: document.getElementById("worldline-count"),
    modified: modifiedCount,
  },
  storage: localStorage,
});
const checksPanel = createChecksPanel({
  element: document.getElementById("checks-panel")!,
  getVerifyReport: (id, generation) => window.selt.getVerifyReport(id, generation),
  getContext: () => {
    const pane = activeId ? panes.get(activeId) : undefined;
    return pane && activeProjectId && pane.projectId === activeProjectId && pane.type === "agent" && !pane.error && pane.cwd ? {
      target: { projectId: activeProjectId, workspaceId: pane.workspaceId, root: pane.cwd,
        terminalId: pane.instanceId, generation: pane.generation },
      activationGeneration: activeProjectGeneration, verify: pane.verify,
    } : null;
  },
});

async function navigateWorkAction(action: WorkSummaryAction, projectId: string): Promise<boolean> {
  const pane = panes.get(action.terminalId);
  if (activeProjectId !== projectId || pane?.projectId !== projectId || pane.generation !== action.generation) return false;
  layout.revealTerminal();
  // Renderer tab selection is immediate, but canonical workspace selection is asynchronous.
  if (!await activatePane(pane.instanceId)) return false;
  if (activeProjectId !== projectId || activeId !== pane.instanceId || panes.get(pane.instanceId) !== pane
    || pane.generation !== action.generation) return false;
  if (action.kind === "plan") {
    activityTabs.select("plan");
    planPanel.classList.remove("collapsed");
  } else if (action.kind === "evidence") {
    activityTabs.select("checks");
    return checksPanel.showCheck();
  }
  focusWorkContext(projectId, action);
  return true;
}

// Focus the canonical project context after Attention or work-search navigation.
function focusWorkContext(projectId: string, action: WorkSummaryAction | null): void {
  if (activeProjectId !== projectId) return;
  const pane = activeId ? panes.get(activeId) : undefined;
  if (action && (pane?.instanceId !== action.terminalId || pane.generation !== action.generation)) return;
  if (action?.kind === "plan") {
    if (action.taskText && pane) activityPane.focusTask(pane, action.taskText);
    else document.getElementById("activity-tab-plan")?.focus();
  } else if (action?.kind === "evidence") checksPanel.focus();
  else pane?.view.focus();
}

const attentionViewEl = document.getElementById("attention-view")!;
const attentionView = createAttentionView({
  element: attentionViewEl,
  heading: document.getElementById("attention-heading")!,
  bridge: window.selt,
  onOverview: (overview) => { projectRail.setOverview(overview); quickOpen.setWorkOverview(overview); },
  onNavigate: async (projectId, action, isCurrent) => {
    if (!isCurrent() || !await activateProject(projectId, action ? "context" : "entry") || !isCurrent()) return false;
    if (action) return navigateWorkAction(action, projectId);
    layout.revealTerminal();
    return true;
  },
  onReveal: (projectId, action) => {
    focusWorkContext(projectId, action);
    if (!attentionViewEl.hidden) setAttentionPopoverOpen(false);
  },
  onInspect: async (result, isCurrent) => {
    if (!isCurrent()) return false;
    const activated = await activateProjectContext(result.folder.projectId, {
      request: async () => result,
      prepareRenderer: ensureEditorModule,
      applyFolder: applyFolderOpened,
      hasProject: (id) => isCurrent() && projectViews.has(id),
      isCurrent: (folder) => isCurrent() && activeProjectId === folder.projectId
        && latestProjectActivationGeneration === folder.activationGeneration
        && appliedProjectFolder?.activationGeneration === folder.activationGeneration,
    });
    if (!activated || !isCurrent()) return false;
    return navigateWorkAction(result.action, result.folder.projectId);
  },
});
// The topbar Attention pill mirrors the canonical count the Attention view
// renders. It never computes work counts of its own.
const attentionCountEl = document.querySelector<HTMLElement>("#attention-heading .attention-count");
const topbarAttention = document.getElementById("btn-topbar-attention") as HTMLButtonElement;
const topbarAttentionCount = document.getElementById("topbar-attention-count")!;
function syncTopbarAttention(): void {
  const raw = attentionCountEl?.textContent?.trim() ?? "…";
  const count = Number.parseInt(raw, 10);
  const known = Number.isFinite(count);
  topbarAttentionCount.textContent = known ? String(count) : raw;
  topbarAttention.classList.toggle("has-attention", known && count > 0);
  topbarAttention.classList.toggle("clear", known && count === 0);
  topbarAttention.classList.toggle("unknown", !known);
  topbarAttention.setAttribute("aria-label", known
    ? `Open attention queue: ${count} item${count === 1 ? "" : "s"}`
    : "Open attention queue: loading");
}
const topbarAttentionObserver = attentionCountEl
  ? new MutationObserver(syncTopbarAttention)
  : null;
topbarAttentionObserver?.observe(attentionCountEl!, { childList: true, characterData: true, subtree: true });
syncTopbarAttention();

function setAttentionPopoverOpen(open: boolean, options?: { restoreFocus?: boolean }): void {
  attentionViewEl.hidden = !open;
  topbarAttention.setAttribute("aria-expanded", String(open));
  topbarAttention.classList.toggle("open", open);
  setSuspensionReason("attention-popover", open);
  if (open) {
    attentionView.focus();
  } else if (options?.restoreFocus) {
    topbarAttention.focus();
  }
}

topbarAttention.addEventListener("click", () => {
  setAttentionPopoverOpen(attentionViewEl.hidden);
});

const onAttentionPointerDown = (e: PointerEvent): void => {
  if (attentionViewEl.hidden) return;
  const target = e.target as Node | null;
  if (target && (attentionViewEl.contains(target) || topbarAttention.contains(target))) return;
  setAttentionPopoverOpen(false);
};
const onAttentionKeyDown = (e: KeyboardEvent): void => {
  if (e.key !== "Escape" || attentionViewEl.hidden) return;
  const inPopover = e.target instanceof Node && attentionViewEl.contains(e.target);
  const modalRoot = document.getElementById("modal-root");
  const modalOpen = modalRoot !== null
    && [...modalRoot.children].some((el) => (el as HTMLElement).style.display !== "none");
  if (!inPopover && modalOpen) return;
  e.preventDefault();
  attentionView.cancelNavigation();
  setAttentionPopoverOpen(false, { restoreFocus: true });
};
document.addEventListener("pointerdown", onAttentionPointerDown);
document.addEventListener("keydown", onAttentionKeyDown, true);

// A clicked native attention notification resolves in main and asks this
// document to reveal the same target the Attention view would navigate to.
let workRevealSeq = 0;
window.selt.onWorkReveal(({ folder, action }) => {
  const seq = ++workRevealSeq;
  const isCurrent = (): boolean => seq === workRevealSeq;
  void (async () => {
    const activated = await activateProjectContext(folder.projectId, {
      request: async () => ({ ok: true as const, folder }),
      prepareRenderer: ensureEditorModule,
      applyFolder: applyFolderOpened,
      hasProject: (id) => isCurrent() && projectViews.has(id),
      isCurrent: (applied) => isCurrent() && activeProjectId === applied.projectId
        && latestProjectActivationGeneration === applied.activationGeneration
        && appliedProjectFolder?.activationGeneration === applied.activationGeneration,
    });
    if (!activated || !isCurrent()) return;
    const pane = panes.get(action.terminalId);
    if (!pane || pane.generation !== action.generation) return;
    const opened = await navigateWorkAction(action, folder.projectId);
    if (opened && isCurrent()) focusWorkContext(folder.projectId, action);
  })();
});
window.addEventListener("unload", () => {
  document.removeEventListener("pointerdown", onAttentionPointerDown);
  document.removeEventListener("keydown", onAttentionKeyDown, true);
  topbarAttentionObserver?.disconnect();
  checksPanel.dispose();
  attentionView.dispose();
  projectRail.dispose();
  terminalEmpty.dispose();
}, { once: true });
let worldlineHydrationEpoch = 0;
let worldlineHydrationTombstones: Set<string> | null = null;

function worldlineProjectEffects() {
  return {
    resetView: () => worldlinesView.resetForProject(),
    clearTombstones: () => {
      worldlineHydrationTombstones = null;
    },
    addTombstone: (comparisonId: string) => worldlineHydrationTombstones?.add(comparisonId),
    removeComparison: (comparisonId: string) => worldlinesView.remove(comparisonId),
    upsert: (summary: Parameters<WorldlinesView["upsert"]>[0]) => worldlinesView.upsert(summary),
    updatePaneTab: (pane: Pane) => updatePaneTab(pane),
    refreshCandidateTest: (pane: Pane) => refreshCandidateTestCommand(pane),
    refreshEditorBadges: () => {
      const editor = activeProjectId ? projectViews.get(activeProjectId)?.editorMgr : baseEditorInstance;
      editor?.refreshBadges();
    },
    updateEditorLock: () => updateEditorLock(),
  };
}

/** Rebuild the active project's worldline panel without letting a prior
 * project's delayed list overwrite the newer UI. Content arrivals stay
 * quiet during the replay; the badge syncs once at the end. */
function hydrateWorldlines(projectId: string | null): void {
  const epoch = ++worldlineHydrationEpoch;
  worldlinesView.setQuiet(true);
  const finish = (): void => {
    if (epoch !== worldlineHydrationEpoch) return;
    worldlinesView.setQuiet(false);
    activityTabs.setContent("worldlines", worldlinesView.size > 0, worldlinesView.size);
  };
  if (!projectId) {
    clearWorldlineProjectUi(panes.values(), worldlineProjectEffects());
    finish();
    return;
  }
  const tombstones = new Set<string>();
  worldlineHydrationTombstones = tombstones;
  const effects = worldlineProjectEffects();
  beginWorldlineHydration(projectId, panes.values(), effects);
  void window.selt.getWorldlines(projectId).then((list) => {
    if (epoch !== worldlineHydrationEpoch) return;
    const evidence = new Map<string, import("../shared/types").EvidenceSummary>();
    const summaries = list.map((summary) => {
      if (summary.evidence) evidence.set(summary.evidence.comparisonId, summary.evidence);
      const { evidence: _evidence, ...withoutEvidence } = summary;
      return withoutEvidence;
    });
    if (!applyWorldlineHydration(activeProjectId, projectId, summaries, tombstones, panes.values(), effects)) {
      finish();
      return;
    }
    for (const summary of evidence.values()) worldlinesView.upsertEvidence(summary);
    if (worldlineHydrationTombstones === tombstones) worldlineHydrationTombstones = null;
    finish();
  }).catch((err) => {
    if (worldlineHydrationTombstones === tombstones) worldlineHydrationTombstones = null;
    if (epoch === worldlineHydrationEpoch && activeProjectId === projectId) {
      toast(`could not load worldlines: ${(err as Error).message}`, "error");
    }
    finish();
  });
}

worldlinesView.bind({
  onCompareBase: (comparisonId, label, relPath, absPath) => {
    void ensureReviewView().then((view) => view.showCandidateDiff(comparisonId, label, relPath, absPath))
      .catch((err) => toast(`could not open Change Review: ${(err as Error).message}`, "error"));
  },
  onCompareAB: (comparisonId, relPath) => {
    void ensureReviewView().then((view) => view.showABDiff(comparisonId, relPath, worldlinesView.rootOf(comparisonId, "A")))
      .catch((err) => toast(`could not open Change Review: ${(err as Error).message}`, "error"));
  },
  onOpenFile: (absPath) => void openFileSmart(absPath, false),
  onOpenTerminal: (terminalId) => activatePaneWhenReady(terminalId),
  isLiveTerminal: (terminalId) => {
    const pane = panes.get(terminalId);
    return !!pane && !pane.error && !pane.exited;
  },
  onContent: (has, count) => {
    // Hydration replays stay quiet in the view and sync once at the end,
    // so every report that reaches here is a live arrival worth announcing.
    activityTabs.setContent("worldlines", has, count);
  },
  onSuggestCommit: (comparisonId, label) => void suggestWorldlineCommitModal(comparisonId, label),
});
const btnForkRun = document.getElementById("btn-fork-run") as HTMLButtonElement;
const challengeRunLabels: Record<ChallengeProfile, string> = {
  "fewer-dependencies": "Deps",
  "preserve-api": "API",
  "simpler-implementation": "Simple",
  "performance-first": "Perf",
};
let challengeRunAnchor: HTMLElement = btnForkRun;
const challengeRunButtons = CHALLENGE_PROFILES.map((profile) => {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "cmp-challenge";
  button.textContent = challengeRunLabels[profile];
  button.dataset.profile = profile;
  button.hidden = true;
  challengeRunAnchor.after(button);
  challengeRunAnchor = button;
  return button;
});

// ---------------------------------------------------------------- panes -----

interface Pane {
  instanceId: string;
  /** Live PTY generation used to fence data, acks, and close requests. */
  generation: number;
  workspaceId: string;
  projectId: string | null;
  view: PtyView;
  container: HTMLElement;
  tabEl: HTMLElement;
  nameEl: HTMLElement;
  statusEl: HTMLElement;
  cwd: string | null;
  busy: boolean;
  activity: AgentActivityView;
  type: "agent" | "shell";
  engine?: "core";
  shellName: string | undefined;
  model: string | null;
  thinkingLevel: string | null;
  usage: string | null;
  error: boolean;
  /** True after pty:exit. The pane remains until the user closes the tab. */
  exited: boolean;
  modified: ModifiedFile[];
  /** Reviewed-at timestamp per path. A later disk change drops the entry, so
   *  the ✓ never survives a rewrite of the file it marked. */
  accepted: Map<string, number>;
  reverted: Set<string>;
  verify: VerifyInfo;
  /** True while a failed/timed-out verify awaits its first view. Cleared on
   *  activate and on every non-fail verify state. Transient UI state. */
  verifyAttention: boolean;
  timeline: TimelineEvent[];
  timelineLoaded: boolean;
  /** Monotonic token for the current timeline/prefix load. */
  timelineRequestToken: number;
  timelinePrefix: Pick<TimelinePrefix, "ok" | "error" | "open" | "activity"> | null;
  recorderState: RecorderState;
  recorderDetail: string | null;
  /** True when this pane was created from the authoritative roster. */
  plan: PlanTask[];
  planLoaded: boolean;
  planLoadAttempts: number;
  /** Bumped on every plan:update push (fetch race guard). */
  planVersion: number;
  dispatchWorker: boolean;
  dispatchTask: string | undefined;
  /** The recorded runs of this terminal (Fork Run button). */
  runs: RunSummary[] | null;
  /** The candidate-local test command label, when this is a candidate. */
  testCommand: string | null;
  /** Invalidates candidate test detection across labels/hydrations. */
  candidateTestEpoch: number;
  /** Last label reconciled from this pane's owning project. */
  worldlineLabel: "A" | "B" | null;
  /** Bounded PTY sequence admission for this pane/document generation. */
  ptySequenceLedger: PtySequenceLedger;
}

const panes = new Map<string, Pane>();
/** Main owns project-entry priority and per-project recency. Renderer only waits for this target. */
let projectTerminalTarget: FolderOpenedPayload["terminal"] = null;
/** Agent auto-opens that arrived while their project was in the background.
 *  Drained as replaceable preview tabs when the project becomes active
 *  again, so a long run never pins a tab per file it touched. */
const pendingToolTargets = new Map<string, Array<{ path: string; workspaceId: string }>>();
const MAX_PENDING_TOOL_TARGETS = 20;
(window as unknown as Record<string, unknown>).__panes = panes;
/** Close fence keyed by the PTY generation that was closed. A later
 *  roster entry with a higher generation is a new life, not a stale push. */
const closingPanes = new Map<string, { generation: number }>();
const pendingTerminalCloses = new Set<Pane>();
let activeId: string | null = null;
let projectCwd: string | null = null;
const prefs = await createPreferences({
  getBaseEditor: () => baseEditorInstance,
  forEachProjectEditor: (fn) => {
    for (const view of projectViews.values()) {
      if (view.editorMgr) fn(view.editorMgr);
    }
  },
  getReviewView: () => reviewView,
  forEachTerminal: (fn) => {
    for (const pane of panes.values()) fn(pane.view);
  },
});
// The e2e suite opens settings through this hook (the menu owns the
// visible entry).
(window as unknown as Record<string, unknown>).__openSettings = () => prefs.openSettings();
let layout!: ReturnType<typeof createLayout>;
let terminalFind!: ReturnType<typeof createTerminalFind>;

function applyTerminalGeneration(pane: Pane, generation: number): void {
  if (pane.generation === generation) return;
  pane.generation = generation;
  pane.ptySequenceLedger.reset();
  // A reused terminal id gets a fresh lifecycle even when its old tab shell
  // is still present in the renderer.
  pane.exited = false;
  pane.error = false;
}

function signalTerminalHydrated(pane: Pane): void {
  if (!pane.error && pane.generation > 0) window.selt.readyTerminal(pane.instanceId, pane.generation);
}

function createPaneShell(instanceId: string): Pane {
  const container = document.createElement("div");
  container.className = "term-pane";
  termContainer.appendChild(container);

  const tabEl = document.createElement("div");
  tabEl.className = "terminal-tab";
  const statusEl = document.createElement("span");
  statusEl.className = "tab-status idle";
  statusEl.title = "idle";
  const typeEl = document.createElement("span");
  typeEl.className = "tab-type";
  const wlineEl = document.createElement("span");
  wlineEl.className = "tab-worldline";
  wlineEl.style.display = "none";
  const nameEl = document.createElement("span");
  nameEl.className = "tab-name";
  nameEl.textContent = "terminal";
  const closeEl = document.createElement("span");
  closeEl.className = "tab-close";
  closeEl.textContent = "×";
  closeEl.title = "Close terminal";
  closeEl.addEventListener("click", (e) => {
    e.stopPropagation();
    void closePane(instanceId);
  });
  tabEl.append(statusEl, nameEl, wlineEl, closeEl);
  tabEl.addEventListener("click", () => activatePane(instanceId));
  termTabsList.appendChild(tabEl);

  const view = new PtyView(
    container,
    // Per-keystroke fire-and-forget: failures stay silent (a toast per keystroke
    // would spam), but the rejection must still be caught, never unhandled.
    (data) => void window.selt.writeTerminal(instanceId, data).catch(() => undefined),
    (cols, rows) => void window.selt.resizeTerminal(instanceId, cols, rows).catch(() => undefined),
    (text) => void window.selt.writeClipboard(text).catch(() => undefined),
    () => window.selt.pasteTerminal(instanceId),
    (message) => toast(message, "error"),
    (files) => window.selt.dropTerminalFiles(instanceId, files),
    {
      theme: prefs.current.theme,
      fontSize: prefs.current.terminalFontSize,
      fontFamily: prefs.current.fontFamily,
    },
    (filePath, line, column) => {
      const targetProjectId = pane.projectId ?? activeProjectId;
      const owner = targetProjectId && pane.workspaceId
        ? { projectId: targetProjectId, workspaceId: pane.workspaceId }
        : undefined;
      void openFileSmart(filePath, false, owner, line, column);
    },
    (url) => openWebPreview(url),
  );
  view.setEngine("core");

  const pane: Pane = {
    instanceId,
    generation: 0,
    workspaceId: "",
    projectId: null,
    view,
    container,
    tabEl,
    nameEl,
    statusEl,
    cwd: null,
    busy: false,
    activity: { state: "idle", reason: null, intervention: null },
    type: "agent",
    engine: "core",
    shellName: undefined,
    model: null,
    thinkingLevel: null,
    usage: null,
    error: false,
    exited: false,
    modified: [],
    accepted: new Map(),
    reverted: new Set(),
    verify: { state: "untested", command: null, summary: null },
    verifyAttention: false,
    timeline: [],
    timelineLoaded: false,
    timelineRequestToken: 0,
    timelinePrefix: null,
    recorderState: "paused",
    recorderDetail: null,
    plan: [],
    planLoaded: false,
    planLoadAttempts: 0,
    planVersion: 0,
    dispatchWorker: false,
    dispatchTask: undefined,
    runs: null,
    testCommand: null,
    candidateTestEpoch: 0,
    worldlineLabel: null,
    ptySequenceLedger: new PtySequenceLedger(),
  };
  panes.set(instanceId, pane);
  pane.tabEl.prepend(typeEl);
  container.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    const items: ContextMenuItem[] = [
      { label: "Copy", action: () => { view.copySelection(); } },
      { label: "Paste", action: () => { void view.pasteClipboard(); } },
    ];
    if (pane.engine === "core" && prefs.committed) {
      items.push({ separator: true });
      items.push({
        label: prefs.committed.showThinking ? "Hide Thinking" : "Show Thinking",
        action: () => commands.execute("toggle-thinking"),
      });
    }
    showContextMenu(items, event.clientX, event.clientY);
  });
  return pane;
}

function applyTypeBadge(pane: Pane): void {
  const badge = pane.tabEl.querySelector(".tab-type") as HTMLElement;
  if (pane.type === "shell" && pane.shellName) {
    badge.textContent = pane.shellName;
    badge.style.display = "";
  } else {
    badge.textContent = "";
    badge.style.display = "none";
  }
}

/** Focus a terminal once its pane exists (Open / Promote can race instances).
 *  Deliberately last-wins: rapid Open/Promote activations end on the newest
 *  intent, and queueing would only flicker through superseded panes first. */
let pendingActivateId: string | null = null;
function activatePaneWhenReady(instanceId: string): void {
  pendingActivateId = instanceId;
  const pane = panes.get(instanceId);
  if (pane && !pane.exited) activatePane(instanceId);
}

/** Paint a tab status dot from activity plus optional unseen-verify flags. */
function applyTabActivity(
  el: HTMLElement,
  presented: { blocked: boolean; working: boolean; blockedLabel: string; idleLabel: string },
  verify: { fail: boolean; timeout: boolean },
): void {
  const working = presented.working && !presented.blocked;
  el.classList.toggle("idle", !working && !presented.blocked);
  el.classList.toggle("busy", working);
  el.classList.toggle("blocked", presented.blocked);
  el.classList.toggle("verify-fail", verify.fail);
  el.classList.toggle("verify-timeout", verify.timeout);
  if (verify.fail) el.title = "unseen verify failure";
  else if (verify.timeout) el.title = "unseen verify timeout";
  else if (presented.blocked) el.title = presented.blockedLabel;
  else if (working) el.title = "agent working";
  else if (presented.idleLabel !== "idle") el.title = presented.idleLabel;
  else el.title = "idle";
}

const activityCueToasts = new Map<string, { dismiss: () => void }>();

function forgetPaneActivityCue(terminalId: string): void {
  forgetActivityCue(terminalId);
  activityCueToasts.get(terminalId)?.dismiss();
  activityCueToasts.delete(terminalId);
}

function revealActivityPane(instanceId: string): void {
  const pane = panes.get(instanceId);
  if (!pane) return;
  layout.revealTerminal();
  if (pane.projectId && pane.projectId !== activeProjectId) {
    const targetProject = pane.projectId;
    void activateProject(targetProject, "context").then((activated) => {
      if (!activated || activeProjectId !== targetProject) return;
      if (panes.has(instanceId)) activatePane(instanceId);
    }).catch((err) => {
      toast(`could not switch projects: ${(err as Error).message}`, "warning");
    });
    return;
  }
  activatePane(instanceId);
}

function announceActivityCue(pane: Pane, kind: "idle" | "blocked"): void {
  const cwd = (pane.projectId ? projectViews.get(pane.projectId)?.cwd : null) ?? pane.cwd ?? "";
  let agents = 0;
  for (const p of panes.values()) {
    if (p.projectId === pane.projectId && p.type === "agent" && !p.error && !p.exited) agents++;
  }
  let terminal: string | undefined;
  if (agents > 1) {
    if (pane.dispatchWorker) terminal = "dispatch";
    else if (pane.worldlineLabel) terminal = pane.worldlineLabel;
    else terminal = pane.nameEl.textContent?.trim() || undefined;
  }
  const targetId = pane.instanceId;
  activityCueToasts.get(targetId)?.dismiss();
  activityCueToasts.set(
    targetId,
    toast(
      activityCueCopy({ kind, project: pathBasename(cwd) || "project", terminal }),
      kind === "blocked" ? "warning" : "info",
      () => revealActivityPane(targetId),
    ),
  );
}

function activatePane(instanceId: string): Promise<boolean> {
  const pane = panes.get(instanceId);
  if (!pane) return Promise.resolve(false);
  removeSplash();
  activeId = instanceId;
  const generation = pane.generation;
  const selected = window.selt.selectTerminal(instanceId, generation).then(async (result) => {
    if (!result.ok) return false;
    await ensureEditorModule();
    if (activeId !== instanceId || panes.get(instanceId) !== pane || pane.generation !== generation) return false;
    applyFolderOpened(result.folder);
    const view = pane.projectId ? projectViews.get(pane.projectId) : undefined;
    return activeId === instanceId && (!view || view.workspace.id === pane.workspaceId);
  }).catch((err) => {
    toast(`could not select the terminal: ${(err as Error).message}`, "warning");
    return false;
  });
  showPane(pane);
  return selected;
}

/** Paint an admitted or explicitly selected pane without another privileged selection. */
function showPane(pane: Pane): void {
  removeSplash();
  const instanceId = pane.instanceId;
  activeId = instanceId;
  // Viewing clears the unseen-failure nudge, including automatic project entry.
  if (pane.verifyAttention) {
    pane.verifyAttention = false;
    updatePaneTab(pane);
  }
  // Scope to this project: background projects keep their own active tab so
  // returning to them shows a pane instead of a blank frame (flicker).
  for (const p of panes.values()) {
    if (p.projectId !== pane.projectId) continue;
    const on = p.instanceId === instanceId;
    p.container.classList.toggle("active", on);
    p.tabEl.classList.toggle("active", on);
  }
  syncPaneVisibility();
  if (pendingActivateId === instanceId) pendingActivateId = null;
  // Measure after layout: fitting synchronously here reads the pre-toggle
  // size, resizes the pty, then the ResizeObserver resizes again — that
  // double SIGWINCH is the tab-switch flicker/size jump.
  pane.view.focus();
  requestAnimationFrame(() => {
    if (activeId === instanceId) {
      pane.tabEl.scrollIntoView({ block: "nearest", inline: "nearest" });
      pane.view.fit();
    }
  });
  renderChrome();
  timelinePane.renderTimeline();
  loadRuns(pane);
  refreshCandidateTestCommand(pane);
}

// ------------------------------------------------------------ fork run -----

/** Fetch the recorded runs of a pane once, then keep them fresh. */
function loadRuns(pane: Pane): void {
  if (pane.runs) {
    updateForkRunButton(pane);
    return;
  }
  void window.selt.getRuns(pane.instanceId).then((runs) => {
    const p = panes.get(pane.instanceId);
    if (!p) return;
    p.runs = runs;
    if (activeId === pane.instanceId) updateForkRunButton(p);
  }).catch((err) => toast(`could not load runs: ${(err as Error).message}`, "error"));
}

/** The newest completed run of the pane, or null. */
function lastCompletedRun(pane: Pane): RunSummary | null {
  if (!pane.runs) return null;
  const settled = pane.runs.filter((r) => r.settledAt !== null);
  return settled.length ? settled[settled.length - 1] : null;
}

const runForkFeedback = createRunForkFeedback({
  getActivePane: () => activeId ? panes.get(activeId) : undefined,
  getPaneById: (id) => panes.get(id),
  getActiveProject: () => ({ id: activeProjectId, generation: activeProjectGeneration }),
  onChange: () => {
    const pane = activeId ? panes.get(activeId) : undefined;
    if (pane) updateForkRunButton(pane);
  },
});

/** Fork Run is enabled only for an eligible completed run; otherwise the
 *  button shows the exact ineligibility reason. */
function updateForkRunButton(pane: Pane): void {
  const run = lastCompletedRun(pane);
  if (!run) {
    btnForkRun.hidden = true;
    for (const button of challengeRunButtons) button.hidden = true;
    return;
  }
  const pending = runForkFeedback.isPending(pane);
  btnForkRun.hidden = false;
  btnForkRun.disabled = pending || !run.replayable;
  btnForkRun.textContent = pending ? "Preparing…" : "Fork Run";
  btnForkRun.setAttribute("aria-busy", String(pending));
  btnForkRun.title = pending ? "Preparing candidates; waiting for confirmed startup"
    : run.replayable
      ? `Fork ${run.id} into candidates A (settled) and B (start) — ${run.promptText ?? ""}`.slice(0, 140)
      : `Fork Run unavailable: ${run.reason ?? "the run is not replayable"}`;
  for (const button of challengeRunButtons) {
    button.hidden = false;
    button.disabled = pending || !run.replayable;
    button.title = pending ? "Candidate preparation is already in progress"
      : run.replayable
        ? `Challenge ${run.id} with ${button.dataset.profile}`
        : `Challenge unavailable: ${run.reason ?? "the run is not replayable"}`;
  }
}

btnForkRun.addEventListener("click", () => {
  const pane = activeId ? panes.get(activeId) : undefined;
  const run = pane ? lastCompletedRun(pane) : null;
  if (!pane || !run || runForkFeedback.isPending(pane)) return;
  if (!run.replayable) {
    toast(`Fork Run unavailable: ${run.reason ?? "the run is not replayable"}`, "warning");
    return;
  }
  void runForkFeedback.request(pane, run.id);
});

for (const button of challengeRunButtons) {
  button.addEventListener("click", () => {
    const pane = activeId ? panes.get(activeId) : undefined;
    const run = pane ? lastCompletedRun(pane) : null;
    const profile = button.dataset.profile as ChallengeProfile | undefined;
    if (!pane || !run || !profile || runForkFeedback.isPending(pane)) return;
    if (!run.replayable) {
      toast(`Challenge unavailable: ${run.reason ?? "the run is not replayable"}`, "warning");
      return;
    }
    void runForkFeedback.request(pane, run.id, profile);
  });
}

/** Candidate terminals detect tests from their own isolated tree. */
function refreshCandidateTestCommand(pane: Pane): void {
  refreshWorldlineCandidateTest(pane, {
    activeProjectId: () => activeProjectId,
    hydrationEpoch: () => worldlineHydrationEpoch,
    isActivePane: (instanceId) => activeId === instanceId,
    paneById: (instanceId) => panes.get(instanceId),
    detectTest: (instanceId) => window.selt.detectTest(instanceId),
    onChanged: (current) => {
      if (activeId === current.instanceId) renderStatus(current);
    },
    onError: (err) => toast(`could not detect tests: ${(err as Error).message}`, "error"),
  });
  // Unlabeled panes own the project-tree cache. Reconcile does not wipe it;
  // coalesce one project detect so package.json changes still refresh.
  if (pane.worldlineLabel === null) {
    scheduleProjectTestCommandRefresh(pane.projectId);
    if (activeId === pane.instanceId) renderStatus(pane);
  }
}

/** Presentation cleanup only. Main has already accepted close or removed ownership. */
function disposePane(pane: Pane): void {
  if (panes.get(pane.instanceId) !== pane) return;
  panes.delete(pane.instanceId);
  forgetPaneActivityCue(pane.instanceId);
  pane.view.dispose();
  pane.container.remove();
  pane.tabEl.remove();
}

/** The next visible tab in this project, or the previous one when the closed tab was last. */
function nextOpenPane(closed: Pane): Pane | undefined {
  const sameProject = (candidate: Pane): boolean => candidate !== closed
    && (closed.projectId === null || candidate.projectId === closed.projectId);
  const list = typeof document === "undefined" ? null : document.getElementById("terminal-tabs-list");
  const tabs = list ? [...list.querySelectorAll<HTMLElement>(".terminal-tab")] : [];
  const ordered = tabs.flatMap((tab) => {
    const candidate = [...panes.values()].find((item) => item.tabEl === tab);
    return candidate && sameProject(candidate) ? [candidate] : [];
  });
  if (ordered.length > 0) {
    const index = tabs.indexOf(closed.tabEl);
    return ordered.find((candidate) => tabs.indexOf(candidate.tabEl) > index) ?? ordered[ordered.length - 1];
  }
  const rest = [...panes.values()].filter(sameProject);
  return rest[rest.length - 1];
}

function showNextPane(closed: Pane): void {
  const next = nextOpenPane(closed);
  if (next) activatePane(next.instanceId);
  else {
    activeId = null;
    renderChrome();
  }
}

async function closePane(instanceId: string): Promise<TerminalCloseResult> {
  const pane = panes.get(instanceId);
  if (!pane || pendingTerminalCloses.has(pane)) return { ok: false, error: "The terminal is unavailable or already closing." };
  const terminalGeneration = pane.generation;
  pendingTerminalCloses.add(pane);
  const wasActive = activeId === instanceId;
  try {
    const result = await window.selt.closeTerminal(instanceId, terminalGeneration);
    if (!result?.ok) {
      if (result?.error) toast(`could not close the terminal: ${result.error}`, "warning");
      return result;
    }
    // A roster push can prune this pane before the reply. Never remove a new life.
    const currentPane = panes.get(instanceId);
    if ((currentPane && currentPane !== pane) || pane.generation !== terminalGeneration) return result;
    closingPanes.set(instanceId, { generation: terminalGeneration });
    if (!currentPane) {
      if (wasActive && (activeId === instanceId || activeId === null || !panes.has(activeId))) showNextPane(pane);
      return result;
    }
    const next = wasActive ? nextOpenPane(pane) : undefined;
    disposePane(pane);
    syncExplorerChanged();
    if (wasActive) {
      if (next) activatePane(next.instanceId);
      else {
        activeId = null;
        renderChrome();
      }
    }
    return result;
  } catch (err) {
    const error = `could not close the terminal: ${(err as Error).message}`;
    toast(error, "warning");
    return { ok: false, error };
  } finally {
    pendingTerminalCloses.delete(pane);
  }
}

function updatePaneTab(pane: Pane): void {
  pane.nameEl.textContent = pane.dispatchWorker ? "dispatch" : pane.cwd ? pathBasename(pane.cwd) : "terminal";
  pane.tabEl.title = pane.dispatchWorker
    ? `dispatch worker — ${pane.dispatchTask ?? "plan task"}`
    : `${pane.cwd ?? "?"}${
        pane.type === "shell" && pane.shellName
          ? ` · ${pane.shellName}${isExternalAgentShell(pane.shellName) ? "" : " shell"}`
          : " · core agent"
      }`;
  const presented = presentActivity(pane);
  // Unseen verify failures hold the tab dot until first view; any newer
  // verify state clears them.
  const failDot = pane.verifyAttention && pane.verify.state === "fail";
  const timeoutDot = pane.verifyAttention && pane.verify.state === "timeout";
  applyTabActivity(pane.statusEl, presented, { fail: failDot, timeout: timeoutDot });
  applyTypeBadge(pane);
  const wlineEl = pane.tabEl.querySelector(".tab-worldline") as HTMLElement;
  updateWorldlinePaneTab(
    activeProjectId,
    pane,
    (instanceId) => worldlinesView.labelOfTerminal(instanceId),
    wlineEl,
  );
  if (!pane.error) {
    const sounded = noteActivityCue(
      pane.instanceId,
      presented.blocked ? "blocked" : presented.working ? "working" : "idle",
      {
        viewing: activityCueIsWatching({
          paneProjectId: pane.projectId,
          activeProjectId,
          activePane: activeId === pane.instanceId,
          tuiFocused: isCoreTerminalFocused() || (isExternalAgentShell(pane.shellName) && isTerminalTextFocused(pane)),
        }),
        windowFocused: document.hasFocus(),
        announceIdle: presented.idleLabel === "idle",
      },
    );
    if (sounded && (pane.type === "agent" || isExternalAgentShell(pane.shellName))) announceActivityCue(pane, sounded);
  }
}

function renderChrome(): void {
  checksPanel.syncContext();
  const pane = activeId ? panes.get(activeId) : undefined;
  terminalEmpty.sync(!activeProjectId ? "no-project" : pane ? "hidden" : "no-terminal");
  if (!pane) {
    statusState.textContent = "no terminal";
    statusCwd.textContent = "";
    statusUsage.hidden = true;
    btnVerify.disabled = true;
    verifyBadge.textContent = "";
    verifyBadge.hidden = true;
    activityPane.clear();
    btnCopySubject.hidden = true;
    btnOpenShell.hidden = true;
    timelinePane.renderTimeline();
    return;
  }
  renderStatus(pane);
  activityPane.renderPlan(pane);
  activityPane.renderModified(pane);
}

function presentActivity(pane: Pane): { blocked: boolean; working: boolean; blockedLabel: string; idleLabel: string } {
  const state = asKnownState(pane.activity?.state, KNOWN_ACTIVITY_STATES);
  const outcomeUnknown = state === "idle" && pane.activity?.reason === "outcome-unknown";
  return {
    blocked: state === "blocked",
    // Explicit idle/working/blocked win. `busy` is only a fallback when
    // activity is missing or hostile so a settle fold cannot flash "working".
    working: state === "working" || (state === "unknown" && pane.busy),
    blockedLabel: presentBlockedLabel(pane.activity?.reason),
    idleLabel: outcomeUnknown ? "idle · turn end unconfirmed" : "idle",
  };
}

/** Status bar and Verify only. Busy ticks must not rebuild the plan or modified lists. */
function renderStatus(pane: Pane): void {
  const presented = presentActivity(pane);
  statusState.textContent = presented.blocked
    ? `● ${presented.blockedLabel}`
    : presented.working
      ? (isExternalAgentShell(pane.shellName) ? `● ${pane.shellName} working` : "● agent working")
      : presented.idleLabel;
  statusState.classList.toggle("busy", presented.working);
  statusState.classList.toggle("blocked", presented.blocked);
  statusCwd.textContent = pane.cwd ?? "";
  renderAgentStatus(pane);
  renderVerify(pane);
  renderHandoff(pane);
}

/** Status bar trailing: usage for the active agent. Model and effort live in the terminal footer. */
function renderAgentStatus(pane: Pane): void {
  const isAgent = pane.type === "agent" && !pane.error;
  statusUsage.hidden = !isAgent || !pane.usage;
  if (!isAgent) return;
  if (pane.usage) {
    statusUsage.textContent = pane.usage;
    statusUsage.title = pane.usage;
  } else {
    statusUsage.textContent = "";
    statusUsage.title = "";
  }
}

/** Verify & Iterate: badge + button for the active terminal. */
let projectTestRefreshQueued: string | null | false = false;
function scheduleProjectTestCommandRefresh(projectId: string | null): void {
  const pending = projectTestRefreshQueued !== false;
  projectTestRefreshQueued = projectId;
  if (pending) return;
  queueMicrotask(() => {
    const id = projectTestRefreshQueued;
    projectTestRefreshQueued = false;
    if (id === false) return;
    void refreshTestCommand(id);
  });
}

async function refreshTestCommand(projectId: string | null = activeProjectId): Promise<void> {
  const requestedGeneration = activeProjectGeneration;
  const requestedProjectId = projectId;
  const detectPane = projectTestDetectPane(requestedProjectId, activeId, panes.values());
  if (!requestedProjectId || !detectPane) return;
  const requestEpoch = ++detectPane.candidateTestEpoch;
  try {
    const t = await window.selt.detectTest(detectPane.instanceId);
    if (
      detectPane.candidateTestEpoch !== requestEpoch
      || requestedGeneration !== activeProjectGeneration
      || activeProjectId !== requestedProjectId
      || detectPane.worldlineLabel !== null
      || panes.get(detectPane.instanceId) !== detectPane
    ) return;
    applyProjectTestDetect(requestedProjectId, t?.label ?? null, panes.values());
  } catch {
    if (
      detectPane.candidateTestEpoch !== requestEpoch
      || requestedGeneration !== activeProjectGeneration
      || activeProjectId !== requestedProjectId
      || detectPane.worldlineLabel !== null
    ) return;
    applyProjectTestDetect(requestedProjectId, null, panes.values());
  }
  const pane = activeId ? panes.get(activeId) : undefined;
  if (pane) renderStatus(pane);
}
(window as unknown as Record<string, unknown>).__refreshTestCommand = refreshTestCommand;
(window as unknown as Record<string, unknown>).__getTestCommand = () => {
  const pane = activeId ? panes.get(activeId) : undefined;
  if (!pane) return null;
  return resolvePaneTestCommand(pane, projectTestCommandFromPanes(pane.projectId, panes.values()));
};

function renderVerify(pane: Pane): void {
  const v = pane.verify;
  const isAgent = pane.type === "agent" && !pane.error;
  if (!isAgent) {
    btnVerify.disabled = true;
    verifyBadge.textContent = "";
    verifyBadge.hidden = true;
    return;
  }
  // Candidate terminals use their own tree's test command.
  const command = resolvePaneTestCommand(pane, projectTestCommandFromPanes(pane.projectId, panes.values()));
  btnVerify.disabled = v.state === "running" || !command;
  btnVerify.title = command ? `Run ${command}` : "No test command detected (package.json, pytest, cargo, go)";
  if (v.state === "untested") {
    verifyBadge.textContent = "";
    verifyBadge.hidden = true;
    return;
  }
  verifyBadge.hidden = false;
  const badgeState = asKnownState(v.state, KNOWN_VERIFY_BADGE_STATES);
  verifyBadge.className = `verify-badge state-${badgeState}`;
  verifyBadge.replaceChildren();
  if (v.state === "running") {
    // Loader: a spinner and a label show that the run is running.
    const spin = document.createElement("span");
    spin.className = "verify-spinner";
    verifyBadge.appendChild(spin);
    verifyBadge.appendChild(document.createTextNode(` verifying · ${v.command ?? ""}`));
  } else if (badgeState === "unknown") {
    verifyBadge.textContent = "unknown";
  } else {
    verifyBadge.textContent =
      v.state === "stale" ? `↻ ${v.summary ?? "outdated"}` : v.state === "pass" ? `✓ ${v.summary ?? "green"}` : v.state === "timeout" ? `⏰ ${v.summary ?? "timed out"}` : v.state === "cancelled" ? `⏸ ${v.summary ?? "cancelled"}` : `✗ ${v.summary ?? "failing"}`;
  }
  verifyBadge.title = v.state === "running" ? "Click to cancel verification" : [
    v.command, v.staleReason ?? (v.state === "fail" ? v.summary : null),
    v.result ? `${new Date(v.result.finishedAt).toLocaleString()} · exit ${v.result.exitCode ?? "unknown"} · ${v.result.finishedAt - v.result.startedAt} ms` : null,
    v.source?.root,
  ].filter(Boolean).join("\n");
}

/** Show the Git handoff after a green Verify or an Accept. Selt never writes Git. */
function renderHandoff(pane: Pane): void {
  const accepted = pane.modified.some((f) => pane.accepted.has(f.path));
  const show = pane.verify.state === "pass" || accepted;
  btnCopySubject.hidden = !show;
  btnOpenShell.hidden = !show;
}

function commitSubjectFromPrompt(text: string | null | undefined): string {
  const line = (text ?? "").split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 0) ?? "";
  const subject = line.replace(/\s+/g, " ").slice(0, 72);
  return subject || "Apply review changes";
}

async function copyCommitSubject(): Promise<void> {
  const pane = activeId ? panes.get(activeId) : undefined;
  if (!pane) return;
  await suggestAndOpenCommitModal(pane.instanceId);
}

/** True while a commit draft request is in flight (no overlapping drafts). */
let commitDraftPending = false;

function setCommitDraftBusy(busy: boolean): void {
  btnCopySubject.disabled = busy;
  const reviewBtn = document.getElementById("review-commit") as HTMLButtonElement | null;
  if (reviewBtn) reviewBtn.disabled = busy;
}

async function copyCommitMessage(message: string): Promise<boolean> {
  try {
    const res = await window.selt.writeClipboard(message);
    if (res.ok) {
      toast("Copied commit message", "info");
      return true;
    }
    toast(res.error ?? "could not copy", "warning");
    return false;
  } catch (err) {
    toast(`could not copy: ${(err as Error).message}`, "warning");
    return false;
  }
}

/** Bind a project to the paste action so modal callbacks stay simple. */
function pasteCommitCommand(projectId: string | null): (cmd: string) => Promise<boolean> {
  return (cmd) => pasteCommitCommandToTerminal(projectId, cmd);
}

/** Draft a commit message for one terminal, falling back to its last task
 *  subject when the model/diff is unavailable. */
async function suggestAndOpenCommitModal(terminalId: string): Promise<void> {
  const pane = panes.get(terminalId);
  if (!pane || commitDraftPending) return;
  commitDraftPending = true;
  setCommitDraftBusy(true);
  let res;
  try {
    res = await window.selt.reviewSuggestCommit({ kind: "terminal", terminalId: pane.instanceId });
  } catch (err) {
    toast(`could not draft a commit message: ${(err as Error).message}`, "warning");
    return;
  } finally {
    commitDraftPending = false;
    setCommitDraftBusy(false);
  }
  const projectId = pane.projectId;
  if (res.ok) {
    await showCommitMessageModal(
      { subject: res.subject, body: res.body },
      {
        onCopy: copyCommitMessage,
        onPasteCommand: pasteCommitCommand(projectId),
      },
    );
    return;
  }
  if (!pane.runs) {
    try {
      pane.runs = await window.selt.getRuns(pane.instanceId);
    } catch {
      pane.runs = [];
    }
  }
  const fallback = commitSubjectFromPrompt(lastCompletedRun(pane)?.promptText);
  await showCommitMessageModal(
    { subject: fallback, body: "", note: `Draft fallback (${res.error}) — edit before copying.` },
    {
      onCopy: copyCommitMessage,
      onPasteCommand: pasteCommitCommand(projectId),
    },
  );
}

/** Draft a commit message for one worldline candidate. */
async function suggestWorldlineCommitModal(comparisonId: string, label: "A" | "B"): Promise<void> {
  if (commitDraftPending) return;
  commitDraftPending = true;
  setCommitDraftBusy(true);
  let res;
  try {
    res = await window.selt.reviewSuggestCommit({ kind: "worldline", comparisonId, label });
  } catch (err) {
    toast(`could not draft a commit message: ${(err as Error).message}`, "warning");
    return;
  } finally {
    commitDraftPending = false;
    setCommitDraftBusy(false);
  }
  if (!res.ok) {
    toast(res.error, "warning");
    return;
  }
  await showCommitMessageModal(
    { subject: res.subject, body: res.body },
    {
      onCopy: copyCommitMessage,
      onPasteCommand: pasteCommitCommand(activeProjectId),
    },
  );
}

/** Paste a commit command into the project's shell without running it. */
async function pasteCommitCommandToTerminal(projectId: string | null, cmd: string): Promise<boolean> {
  const targetProject = projectId ?? activeProjectId;
  layout.revealTerminal();
  const existing = [...panes.values()].find((p) => p.projectId === targetProject && p.type === "shell" && !p.error);
  let shellId = existing?.instanceId ?? null;
  if (existing) {
    activatePane(existing.instanceId);
  } else {
    try {
      const res = await window.selt.createTerminal({ type: "shell", projectId: targetProject ?? undefined });
      if (!res.ok || !res.id) {
        toast(res.error ?? "could not open a shell", "warning");
        return false;
      }
      shellId = res.id;
      if (panes.has(shellId)) activatePane(shellId);
    } catch (err) {
      toast(`could not open a shell: ${(err as Error).message}`, "warning");
      return false;
    }
  }
  if (!shellId) return false;
  try {
    // No trailing newline: the user reviews and runs the command themselves.
    await window.selt.writeTerminal(shellId, cmd);
    toast("Pasted git commit command into terminal", "info");
    return true;
  } catch (err) {
    toast(`could not paste the command: ${(err as Error).message}`, "warning");
    return false;
  }
}

async function focusProjectShell(): Promise<void> {
  const pane = activeId ? panes.get(activeId) : undefined;
  const projectId = pane?.projectId ?? activeProjectId;
  layout.revealTerminal();
  const existing = [...panes.values()].find((p) => p.projectId === projectId && p.type === "shell" && !p.error);
  if (existing) {
    activatePane(existing.instanceId);
    return;
  }
  try {
    const res = await window.selt.createTerminal({ type: "shell", projectId: projectId ?? undefined });
    if (!res.ok) toast(res.error ?? "could not open a shell", "warning");
    else if (res.id && panes.has(res.id)) activatePane(res.id);
  } catch (err) {
    toast(`could not open a shell: ${(err as Error).message}`, "warning");
  }
}

// ---------------------------------------------------------------- commands --

async function openFileSmart(
  path: string,
  preview = true,
  requestedOwner?: ProjectWorkspaceRef,
  line?: number,
  column?: number,
): Promise<void> {
  // Every caller floats this call: nothing inside may ever reject. The inner
  // function reports its own failures; this wrapper catches sync surprises
  // (routing, reveal) so a bad open toasts instead of going unhandled.
  try {
    await openFileSmartInner(path, preview, requestedOwner, line, column);
  } catch (err) {
    toast(`could not open ${pathBasename(path)}: ${(err as Error).message}`, "error");
  }
}

async function openFileSmartInner(
  path: string,
  preview: boolean,
  requestedOwner: ProjectWorkspaceRef | undefined,
  line: number | undefined,
  column: number | undefined,
): Promise<void> {
  if (reviewView?.isVisible) reviewView.hide();
  const requestedView = activeProjectId ? projectViews.get(activeProjectId) : null;
  const target = resolveFileNavigation(path, projectViews, requestedOwner ?? (requestedView
    ? { projectId: requestedView.id, workspaceId: requestedView.workspace.id }
    : null));
  if (!target) {
    toast(`could not open ${pathBasename(path)}: file owner is unavailable`, "error");
    return;
  }
  const { path: abs, owner } = target;
  if (activeProjectId !== owner.projectId && !(await activateProject(owner.projectId, "context"))) return;
  // Activation or close may supersede this request during the IPC round trip.
  const view = projectViews.get(owner.projectId);
  if (!view || activeProjectId !== owner.projectId) return;
  // Expand the editor only once the target project is known and in front:
  // revealing before routing resizes the terminal twice on cross-project opens.
  layout.revealEditor();
  try {
    await ensureEditorModule();
    if (projectViews.get(owner.projectId) !== view || activeProjectId !== owner.projectId) return;
    await ensureProjectEditor(view).openFile(abs, { preview, owner, line, column });
    // Navigation and editor keys use canonical paths; the project may retain a macOS alias.
    // A successful open is the recency signal, whatever path led here.
    const root = canonicalizePath(view.cwd);
    const rel = abs.startsWith(`${root}/`) ? abs.slice(root.length + 1) : null;
    if (rel) void window.selt.recordRecentFile(owner.projectId, rel).catch(() => undefined);
  } catch (err) {
    toast(`could not open ${pathBasename(abs)}: ${(err as Error).message}`, "error");
  }
}

// ---------------------------------------------------------------- panels ----

async function createExternalTerminal(cli: ExternalCli): Promise<{ ok: boolean; error?: string }> {
  const projectId = activeProjectId;
  const projectGeneration = activeProjectGeneration;
  if (!projectId) return { ok: false, error: "Open a project first." };
  try {
    const result = await window.selt.createTerminal({ type: "shell", cli, projectId });
    if (result.ok && result.id && activeProjectId === projectId && activeProjectGeneration === projectGeneration) {
      activatePaneWhenReady(result.id);
    }
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Could not create terminal." };
  }
}

async function createProjectTerminal(type: "agent" | "shell", shell?: string): Promise<{ ok: boolean; error?: string }> {
  const projectId = activeProjectId;
  const projectGeneration = activeProjectGeneration;
  if (!projectId) return { ok: false, error: "Open a project first." };
  const source = activeId ? panes.get(activeId) : undefined;
  const fromTerminalId = type === "agent" && source?.projectId === projectId && !source.error && !source.exited
    ? source.instanceId : undefined;
  try {
    const result = await window.selt.createTerminal({
      type, projectId,
      ...(shell ? { shell } : {}), ...(fromTerminalId ? { fromTerminalId } : {}),
    });
    if (result.ok && result.id && activeProjectId === projectId && activeProjectGeneration === projectGeneration) {
      activatePaneWhenReady(result.id);
    }
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Could not create terminal." };
  }
}

const terminalEmptyEl = document.getElementById("terminal-empty")!;
applyEmptyStateShortcutHints(terminalEmptyEl);
const terminalEmpty = createTerminalEmpty({
  element: terminalEmptyEl,
  onOpenProject: async () => {
    await window.selt.projectOpen();
    return { ok: true };
  },
  onCreateAgent: () => createProjectTerminal("agent"),
  onOpenShell: () => createProjectTerminal("shell"),
});

const terminalMenu = createTerminalMenu({
  button: btnNewTerminal,
  onCreateAgent: () => createProjectTerminal("agent"),
  onOpenShell: (shell) => createProjectTerminal("shell", shell),
  onOpenCli: (cli) => createExternalTerminal(cli),
  onError: (message) => toast(message, "warning"),
});
window.addEventListener("unload", () => terminalMenu.dispose(), { once: true });
window.selt.onProjectClosed(({ projectId, activationGeneration }) => {
  if (Number.isSafeInteger(activationGeneration) && activationGeneration > latestProjectActivationGeneration) {
    latestProjectActivationGeneration = activationGeneration;
  }
  removeProjectView(projectId);
  if (projectViews.size === 0) {
    projectCwd = null;
    explorer.setProject(null, null, null, false);
    getBaseEditor().setProjectOpen(false);
  }
});
btnNewProject.addEventListener("click", () => {
  void window.selt.projectOpen().catch((err) => {
    toast(`could not open a project: ${(err as Error).message}`, "warning");
  });
});
document.getElementById("right-pane")!.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement) || !target.closest(".empty-open-folder")) return;
  void window.selt.projectOpen().catch((err) => {
    toast(`could not open a project: ${(err as Error).message}`, "warning");
  });
});
// Double-click on the empty bar area opens a new project tab.
projectTabsEl.addEventListener("dblclick", (e) => {
  if ((e.target as HTMLElement).closest(".project-tab, #btn-new-project")) return;
  void window.selt.projectOpen().catch((err) => {
    toast(`could not open a project: ${(err as Error).message}`, "warning");
  });
});

btnCopySubject.addEventListener("click", () => void copyCommitSubject());
btnOpenShell.addEventListener("click", () => void focusProjectShell());
btnVerify.addEventListener("click", () => {
  const id = activeId;
  if (!id) return;
  void window.selt.runVerify(id).then((res) => {
    if (!res.ok) toast(res.error ?? "verify failed to start", "warning");
  }).catch((err) => toast(`verify failed to start: ${(err as Error).message}`, "warning"));
});
verifyBadge.addEventListener("click", () => {
  const pane = activeId ? panes.get(activeId) : undefined;
  // The badge already shows the verdict summary; a click only cancels a run.
  if (!pane || pane.verify.state !== "running") return;
  void window.selt.cancelVerify(pane.instanceId).then((res) => {
    if (!res.ok) toast(res.error ?? "verify could not be cancelled", "warning");
  }).catch((err) => toast(`verify could not be cancelled: ${(err as Error).message}`, "warning"));
});

// ---------------------------------------------------------------- layout ---
// Occupancy policy stays at the entry: it reads project tabs, review, and
// the base editor. The layout owner consumes the boolean.
function editorPaneOccupied(): boolean {
  if (reviewView?.isVisible === true) return true;
  if (activeProjectId) {
    return projectViews.get(activeProjectId)?.editorMgr?.hasOpenTabs() === true;
  }
  return baseEditorInstance?.hasOpenTabs() === true;
}

layout = createLayout({
  elements: {
    splitEl: document.getElementById("main-split")!,
    leftPane,
    rightPaneEl,
    explorerEl,
    explorerDividerEl: document.getElementById("explorer-divider")!,
    modifiedPanelEl: document.getElementById("modified-panel")!,
    modifiedList,
    modifiedResizeEl: document.getElementById("modified-resize")!,
    termContainer,
    divider: document.getElementById("divider")!,
    btnMinExplorer,
    btnMinTerminal,
    btnMinEditor,
  },
  editorOccupied: editorPaneOccupied,
  layoutEditors: () => {
    if (editorModule) activeEditor().layout();
  },
  layoutActiveTerminal: () => {
    const active = activeId ? panes.get(activeId) : undefined;
    if (active && active.projectId === activeProjectId) active.view.fit();
  },
  setModifiedTabVisible: (visible) => activityTabs.setTabVisible("modified", visible),
  onOverlayDragChange: (dragging) => setSuspensionReason("layout-drag", dragging),
  onLayoutChanged: () => {
    // A collapsed or fullscreen editor hides the preview; a resize moves it.
    setSuspensionReason("layout", previewOccludedByLayout());
    syncActiveWebPreviewBounds();
  },
});

// ------------------------------------------------------- web preview occlusion
// A native WebContentsView composites above the DOM and steals pointer events,
// so every overlay suspends it. Reasons stack; the view returns only when the
// last one clears.
const previewSuspension = new PreviewSuspensionCoordinator();
const suspensionReasons = new Set<string>();

function setSuspensionReason(reason: string, active: boolean): void {
  if (active === suspensionReasons.has(reason)) return;
  if (active) {
    suspensionReasons.add(reason);
    previewSuspension.suspend(reason);
  } else {
    suspensionReasons.delete(reason);
    previewSuspension.resume(reason);
  }
}

function previewEditor(): EditorManagerInstance | null {
  return activeProjectId ? projectViews.get(activeProjectId)?.editorMgr ?? null : baseEditorInstance;
}

previewSuspension.onChange((suspended) => {
  const editor = previewEditor();
  editor?.setWebPreviewSuspended(suspended);
  if (!suspended) editor?.syncWebPreviewBounds();
});

function syncActiveWebPreviewBounds(): void {
  previewEditor()?.syncWebPreviewBounds();
}

function previewOccludedByLayout(): boolean {
  return layout.isFullscreenLayout()
    || rightPaneEl.classList.contains("minimized")
    || rightPaneEl.clientWidth < 1
    || rightPaneEl.clientHeight < 1;
}

function modalOverlayOpen(): boolean {
  const root = document.getElementById("modal-root");
  if (!root) return false;
  for (const node of root.children) {
    if (!(node instanceof HTMLElement)) continue;
    if (!node.matches(".modal-backdrop, .settings-backdrop")) continue;
    if (node.hidden || node.style.display === "none") continue;
    return true;
  }
  return false;
}

function floatingOverlayOpen(): boolean {
  if (document.querySelector(".context-menu, .terminal-menu, .tab-grabbed")) return true;
  const find = document.querySelector(".terminal-find") as HTMLElement | null;
  if (find && !find.hidden) return true;
  const toasts = document.querySelector(".toast-container");
  return !!toasts && toasts.childElementCount > 0;
}

/** Follow the toast stack (it is created lazily and may be recreated). */
let toastStack: Element | null = null;
let toastStackObserver: MutationObserver | null = null;
function syncToastStackObserver(): void {
  const stack = document.querySelector(".toast-container");
  if (stack === toastStack) return;
  toastStackObserver?.disconnect();
  toastStackObserver = null;
  toastStack = stack;
  if (!stack) return;
  toastStackObserver = new MutationObserver(syncOverlayReasons);
  toastStackObserver.observe(stack, { childList: true });
}

function syncOverlayReasons(): void {
  setSuspensionReason("modal", modalOverlayOpen());
  setSuspensionReason("splash", document.getElementById("splash") !== null);
  setSuspensionReason("floating", floatingOverlayOpen());
  syncToastStackObserver();
}

const modalOverlayObserver = new MutationObserver(syncOverlayReasons);
const modalRoot = document.getElementById("modal-root");
if (modalRoot) {
  modalOverlayObserver.observe(modalRoot, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["style", "hidden", "class"],
  });
}
const floatingOverlayObserver = new MutationObserver(syncOverlayReasons);
floatingOverlayObserver.observe(document.body, { childList: true });
const hiddenAttributeObserver = new MutationObserver(syncOverlayReasons);
hiddenAttributeObserver.observe(document.body, { attributes: true, attributeFilter: ["hidden"], subtree: true });
const tabDragObserver = new MutationObserver(syncOverlayReasons);
for (const strip of [termTabsList, projectTabsEl]) {
  tabDragObserver.observe(strip, { childList: true, attributes: true, attributeFilter: ["class"] });
}
syncOverlayReasons();
window.addEventListener("unload", () => {
  modalOverlayObserver.disconnect();
  floatingOverlayObserver.disconnect();
  hiddenAttributeObserver.disconnect();
  tabDragObserver.disconnect();
  toastStackObserver?.disconnect();
}, { once: true });

// File-menu commands + layout/toggle commands
/**
 * Route a menu edit command to the focused surface. The editor runs its own
 * action. A focused terminal selects its whole buffer. Any other input uses
 * the browser command.
 */
function runMenuEdit(kind: "undo" | "redo" | "select-all"): void {
  if (activeEditor().runMenuEdit(kind)) return;
  const pane = activeId ? panes.get(activeId) : undefined;
  // NOTE: document.execCommand is deprecated but has no replacement for
  // undo/redo/select-all on unfocused surfaces (navigator.clipboard only
  // covers copy/cut/paste, already used on the clipboard path). Keep until
  // browsers ship an equivalent; the calls below are the only three left.
  if (pane && !pane.error) {
    const term = pane.view.getTerminal();
    if (term.textarea && document.activeElement === term.textarea) {
      if (kind === "select-all") term.selectAll();
      else document.execCommand(kind);
      return;
    }
  }
  if (kind === "select-all") document.execCommand("selectAll");
  else document.execCommand(kind);
}

function runClipboardCommand(command: "copy" | "cut" | "paste"): void {
  // The Electron menu eats the keystroke before Monaco sees it. Clipboard
  // writes go through the host clipboard IPC, not execCommand, because
  // EditContext has no focused textarea for a native cut/copy/paste.
  if (activeEditor().runMenuEdit(command)) return;
  const pane = activeId ? panes.get(activeId) : undefined;
  const term = pane?.view.getTerminal();
  if (pane && term?.textarea && document.activeElement === term.textarea) {
    if (command === "copy" || command === "cut") {
      // A terminal has no cuttable text: cutting copies the selection.
      if (pane.view.copySelection()) return;
      if (command === "copy") void window.selt.writeTerminal(pane.instanceId, "\x03").catch(() => undefined);
      return;
    }
    void pane.view.pasteClipboard();
    return;
  }
  void window.selt.editClipboard(command).catch(() => toast("could not access the clipboard", "warning"));
}

const commands = new CommandDispatcher();

// File & Explorer commands
commands.register("new-file", () => explorer.handleCommand("new-file"));
commands.register("new-folder", () => explorer.handleCommand("new-folder"));
commands.register("rename", () => explorer.handleCommand("rename"));
commands.register("delete", () => explorer.handleCommand("delete"));
commands.register("refresh", () => explorer.handleCommand("refresh"));
commands.register("save", () => {
  void activeEditor().saveActive();
});
commands.register("save-all", () => {
  void activeEditor().flushAll().then((res) => {
    if (!res.ok) toast(`could not save: ${res.failed.map((p) => pathBasename(p)).join(", ")}`, "warning");
  });
});

// Edit commands
commands.register("undo", () => runMenuEdit("undo"));
commands.register("redo", () => runMenuEdit("redo"));
commands.register("cut", () => runClipboardCommand("cut"));
commands.register("copy", () => runClipboardCommand("copy"));
commands.register("paste", () => runClipboardCommand("paste"));
commands.register("select-all", () => runMenuEdit("select-all"));

// Terminal commands
commands.register("new-terminal", () => {
  layout.revealTerminal();
  attentionView.cancelNavigation();
  void terminalMenu.open();
});
commands.register("next-terminal", () => cycleTerminals(1));
commands.register("previous-terminal", () => cycleTerminals(-1));
commands.register("toggle-thinking", () => {
  if (!prefs.committed) {
    toast("Could not load settings", "error");
    return;
  }
  const next = !prefs.committed.showThinking;
  void window.selt.updatePreferences({ patch: { showThinking: next }, activateShortcuts: false }).then((saved) => {
    prefs.apply({ next: saved, persist: false, activateShortcuts: false });
  }).catch(() => toast("Could not save settings", "error"));
});
function openGithubIntake(initialRef?: string): void {
  if (!activeProjectId) {
    toast("Open a project first", "warning");
    return;
  }
  showGithubIntakeModal({
    projectId: activeProjectId,
    terminalId: activeId,
    initialRef,
    onDone: (result) => {
      layout.revealTerminal();
      void activatePane(result.terminalId);
      if (result.kind === "plan") {
        activityTabs.select("plan");
        planPanel.classList.remove("collapsed");
      }
    },
  });
}

commands.register("import-github", () => openGithubIntake());
commands.register("next-project", () => cycleProjects(1));
commands.register("previous-project", () => cycleProjects(-1));
commands.register("terminal-find", () => {
  if (activeEditor().runMenuEdit("find")) return;
  terminalFind.open();
});

// ---- terminal find ----
terminalFind = createTerminalFind({
  termContainer,
  getActivePane: () => (activeId ? panes.get(activeId) : undefined),
  getPaneById: (id) => panes.get(id),
});

// ---- tab cycling ----
// Tab order is DOM order: drag reorder moves nodes without touching the
// maps, so both cycles read the strips and match elements back to ids.

function orderedProjectPanes(): Pane[] {
  const byTab = new Map<HTMLElement, Pane>();
  for (const p of panes.values()) byTab.set(p.tabEl, p);
  const out: Pane[] = [];
  for (const el of termTabsList.children) {
    const pane = byTab.get(el as HTMLElement);
    if (pane && pane.projectId === activeProjectId) out.push(pane);
  }
  return out;
}

function cycleTerminals(delta: 1 | -1): void {
  const list = orderedProjectPanes();
  if (list.length < 2) return;
  const index = list.findIndex((p) => p.instanceId === activeId);
  const next = list[(index + delta + list.length) % list.length];
  if (next) activatePane(next.instanceId);
}

/** Project shortcuts follow the same visible order as the rail. */
function orderedProjectIds(): string[] {
  return projectRail.orderedIds();
}

function cycleProjects(delta: 1 | -1): void {
  const ids = orderedProjectIds();
  if (ids.length < 2) return;
  const index = activeProjectId ? ids.indexOf(activeProjectId) : -1;
  const next = ids[(index + delta + ids.length) % ids.length];
  if (next) {
    void enterProject(next).catch((err) => {
      toast(`could not switch projects: ${(err as Error).message}`, "warning");
    });
  }
}

function activateProjectByIndex(index: number): void {
  const id = orderedProjectIds()[index];
  if (id) {
    void enterProject(id).catch((err) => {
      toast(`could not switch projects: ${(err as Error).message}`, "warning");
    });
  }
}

for (let i = 1; i <= 9; i++) {
  commands.register(`project-${i}` as CommandId, () => activateProjectByIndex(i - 1));
}

// ---- keyboard shortcuts ----
// Menu accelerators cannot capture Tab keys. The renderer matches keydown
// events against the same shortcut map the menu uses. Working menu
// accelerators consume their keys first, so this path never double-fires.
// While settings is open its shortcut recorder owns the keys, and the menu
// accelerators are blank; the bridge must not fire behind the modal.

/** True when a search or confirm modal is covering the window. */
function searchModalOpen(): boolean {
  for (const node of document.querySelectorAll("#modal-root .modal-backdrop")) {
    if (!(node instanceof HTMLElement)) continue;
    if (node.hidden || node.style.display === "none") continue;
    return true;
  }
  return false;
}
function normalizeShortcut(value: string): string {
  return value.replace("CmdOrCtrl", isMacPlatform() ? "Cmd" : "Ctrl");
}

const EXTERNAL_AGENT_SHELLS = new Set(["Codex", "Claude", "Grok", "Gemini", "Muse"]);

function isExternalAgentShell(name: string | undefined): boolean {
  return name !== undefined && EXTERNAL_AGENT_SHELLS.has(name);
}

function isTerminalTextFocused(pane: Pane | undefined): boolean {
  if (!pane || pane.error || pane.exited) return false;
  const textarea = pane.view.getTerminal().textarea;
  return !!textarea && document.activeElement === textarea;
}

/** True when a live core TUI owns keyboard focus: its textarea is the focused element of the active core pane. Shells and exited panes keep menu behavior. */
function isCoreTerminalFocused(): boolean {
  const pane = activeId ? panes.get(activeId) : undefined;
  if (!pane || pane.error || pane.exited || pane.engine !== "core") return false;
  const textarea = pane.view.getTerminal().textarea;
  return !!textarea && document.activeElement === textarea;
}

/** Push menu-accelerator scope to main when terminal focus changes. The menu blanks the TUI-owned chords while a core terminal is focused so they reach the pty; reports only on change. */
let lastReportedTerminalFocus = false;
function syncTerminalFocusScope(): void {
  const focused = isCoreTerminalFocused();
  if (focused === lastReportedTerminalFocus) return;
  lastReportedTerminalFocus = focused;
  void window.selt.setTerminalFocus(focused).catch(() => undefined);
}
document.addEventListener("focusin", syncTerminalFocusScope);
document.addEventListener("focusout", syncTerminalFocusScope);
// The e2e suites poll the last scope reported to main: menu scoping crosses
// async IPC, so suites settle it before pressing TUI chords.
(window as unknown as Record<string, unknown>).__terminalFocusScope = () => lastReportedTerminalFocus;

let cachedShortcutSource: typeof prefs.current.shortcuts | null = null;
let cachedShortcutLookup = new Map<string, CommandId>();

window.addEventListener(
  "keydown",
  (e) => {
    // A visible modal owns the keyboard. Hidden search backdrops stay mounted
    // with display:none and must not block shortcuts.
    if (prefs.settingsView.isOpen || searchModalOpen()) return;
    // Cmd/Ctrl + 1..9 jumps between open projects in rail order. The menu
    // keeps its own Ctrl accelerators; this path also covers Cmd on macOS.
    // Inputs and a focused core TUI keep the chord for themselves.
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      if (isCoreTerminalFocused()) return;
      e.preventDefault();
      e.stopPropagation();
      activateProjectByIndex(Number(e.code.slice(5)) - 1);
      return;
    }
    const computed = shortcutForEvent(e);
    if (!computed) return;
    const target = normalizeShortcut(computed);
    // A focused core TUI owns Ctrl+P (next model) and Ctrl+R (history
    // search): let those chords fall through to the pty instead of running
    // their bound command. The menu blanks the same chords (see
    // syncTerminalFocusScope), so neither layer steals them on Windows/Linux.
    if (isTuiOwnedShortcut(target) && isCoreTerminalFocused()) return;
    if (cachedShortcutSource !== prefs.current.shortcuts) {
      cachedShortcutSource = prefs.current.shortcuts;
      const entries = Object.entries(prefs.current.shortcuts) as [CommandId, string][];
      cachedShortcutLookup = new Map(
        entries.filter(([, bound]) => Boolean(bound)).map(([cmd, bound]) => [normalizeShortcut(bound), cmd]),
      );
    }
    const command = cachedShortcutLookup.get(target);
    if (!command || !commands.has(command)) return;
    e.preventDefault();
    e.stopPropagation();
    commands.execute(command);
  },
  true,
);

// Scroll over a tab strip cycles its tabs (iTerm-style). The accumulator
// turns one trackpad gesture into one switch; the idle timer drops stale
// scroll so a slow rub never fires late.
function setupWheelCycling(el: HTMLElement, cycle: (delta: 1 | -1) => void): void {
  let acc = 0;
  let idle: number | null = null;
  el.addEventListener(
    "wheel",
    (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      acc += e.deltaY;
      if (idle !== null) window.clearTimeout(idle);
      idle = window.setTimeout(() => {
        acc = 0;
        idle = null;
      }, 300);
      if (Math.abs(acc) < 50) return;
      const delta = acc > 0 ? 1 : -1;
      acc = 0;
      cycle(delta);
    },
    { passive: true },
  );
}
setupWheelCycling(termTabsList, cycleTerminals);

// View & Layout commands
commands.register("fullscreen", () => layout.applyLayout("terminal-fullscreen"));
commands.register("layout-terminal-left", () => layout.applyLayout("terminal-left"));
commands.register("layout-terminal-right", () => layout.applyLayout("terminal-right"));
commands.register("layout-terminal-top", () => layout.applyLayout("terminal-top"));
commands.register("layout-terminal-bottom", () => layout.applyLayout("terminal-bottom"));
commands.register("toggle-explorer", () => { if (activeProjectId) layout.toggleExplorer(); });
commands.register("toggle-terminal", () => { if (activeProjectId) layout.requestMinimize("terminal"); });
commands.register("toggle-editor", () => { if (activeProjectId) layout.requestMinimize("editor"); });
commands.register("toggle-modified", () => layout.toggleModified());
commands.register("open-web-preview", () => {
  if (!activeProjectId) return;
  void showInput("Open Web Preview", "http://localhost:3000", "http://localhost:3000").then((result) => {
    if (result.cancelled) return;
    openWebPreview(result.value ?? "");
  });
});
btnOpenPreview?.addEventListener("click", () => commands.execute("open-web-preview"));
commands.register("attention", () => setAttentionPopoverOpen(true));
commands.register("session-search", () => sessionSearch.open());
quickOpen.bind({
  // An explicit modal pick is a direct gesture: take editor focus so the
  // keyboard flow (Cmd+P, Enter, type) works without an extra click.
  onOpenFile: (relPath) =>
    void openFileSmart(relPath, true).then(() => {
      activeEditor().focusEditor();
      void explorer.reveal(relPath);
    }),
  onOpenContentHit: (relPath, line, column) => openContentHit(relPath, line, column),
  onContentResults: (pattern, hits, truncated, error) => {
    explorer.showContentResults(pattern, hits, truncated, error);
    if (hits.length > 0 || Boolean(error)) layout.setExplorerMinimized(false);
  },
  contentGeneration: () => explorer.contentGeneration(),
  onExecuteCommand: (command) => commands.execute(command),
  onOpenWork: (target, isCurrent) => attentionView.revealWork(target, isCurrent),
  onOpenGithub: (ref) => openGithubIntake(ref),
  getShortcut: (command) => prefs.current.shortcuts[command] ?? "",
});
commands.register("quick-open", () => quickOpen.open("files"));
commands.register("content-search", () => quickOpen.open("content"));
commands.register("command-palette", () => quickOpen.open("all"));

// Settings
commands.register("open-settings", () => prefs.openSettings());

// ---- top command bar ----
applyEmptyStateShortcutHints(document.getElementById("topbar")!);
document.getElementById("btn-topbar-omnibar")?.addEventListener("click", () => quickOpen.open("all"));
function syncTopbarEditor(): void {
  if (!btnTopbarEditor) return;
  const open = !rightPaneEl.classList.contains("minimized") && !layout.isFullscreenLayout();
  btnTopbarEditor.classList.toggle("active", open);
  btnTopbarEditor.setAttribute("aria-pressed", String(open));
}
btnTopbarEditor?.addEventListener("click", () => { if (activeProjectId) layout.requestMinimize("editor"); });
document.getElementById("btn-topbar-settings")?.addEventListener("click", () => commands.execute("open-settings"));
function syncTopbarExplorer(): void {
  const open = !explorerEl.classList.contains("minimized") && !layout.isFullscreenLayout();
  btnTopbarExplorer.classList.toggle("active", open);
  btnTopbarExplorer.setAttribute("aria-pressed", String(open));
}
btnTopbarExplorer.addEventListener("click", () => commands.execute("toggle-explorer"));
const mainSplitEl = document.getElementById("main-split");
const topbarExplorerObserver = new MutationObserver(syncTopbarExplorer);
topbarExplorerObserver.observe(explorerEl, { attributes: true, attributeFilter: ["class"] });
const topbarEditorObserver = new MutationObserver(syncTopbarEditor);
topbarEditorObserver.observe(rightPaneEl, { attributes: true, attributeFilter: ["class"] });
const topbarSplitObserver = new MutationObserver(() => {
  syncTopbarExplorer();
  syncTopbarEditor();
});
if (mainSplitEl) topbarSplitObserver.observe(mainSplitEl, { attributes: true, attributeFilter: ["class"] });
syncTopbarExplorer();
syncTopbarEditor();
window.addEventListener("unload", () => {
  topbarExplorerObserver.disconnect();
  topbarEditorObserver.disconnect();
  topbarSplitObserver.disconnect();
}, { once: true });

window.selt.onMenuCommand((cmd) => {
  commands.execute(cmd.command);
});

// OS file drops anywhere on the terminal column: a tab takes them for its
// own terminal (and comes to the front), anywhere else the active one.
createTerminalDropZone({
  zones: [document.getElementById("terminal-tabs")!, termContainer],
  highlight: termContainer,
  canDrop: () => activeId !== null && panes.has(activeId),
  dropFiles: (files, target) => {
    const tabEl = target instanceof Element ? target.closest(".terminal-tab") : null;
    const tabPane = tabEl ? [...panes.values()].find((p) => p.tabEl === tabEl) : undefined;
    if (tabPane && tabPane.instanceId !== activeId) activatePane(tabPane.instanceId);
    const pane = tabPane ?? (activeId ? panes.get(activeId) : undefined);
    if (pane) void pane.view.dropFiles(files);
  },
});

attachTabReorder(projectTabsEl, {
  tabClass: "project-tab",
  axis: "vertical",
  onCommit: () => persistProjectOrder(orderedProjectIds()),
});
attachTabReorder(termTabsList, {
  tabClass: "terminal-tab",
  canDrag: (tab) => tab.style.display !== "none",
  onCommit: () => {
    if (!activeProjectId) return;
    const ids = orderedProjectPanes().map((pane) => pane.instanceId);
    void window.selt.reorderTerminals(activeProjectId, ids).catch((err) => {
      toast(`could not save terminal tab order: ${(err as Error).message}`, "warning");
    });
  },
});

// -------------------------------------------------------- agent events ----

function renderAcceptedPtyRecords(
  pane: Pane,
  records: Array<{ kind: "data"; sequence: number; data: string } | { kind: "exit"; sequence: number; code: number }>,
  id: string,
  generation: number,
  windowGeneration: number,
  rendererGeneration: number,
): void {
  for (const record of records) {
    if (record.kind === "data") {
      pane.view.write(record.data, () => {
        window.selt.acknowledgePtyData({
          id,
          generation,
          windowGeneration,
          rendererGeneration,
          sequence: record.sequence,
        });
      });
      continue;
    }
    pane.exited = true;
    // The TUI is gone: un-scope the menu so Ctrl+P / Ctrl+R run their bound commands again while this pane stays focused.
    syncTerminalFocusScope();
    pane.view.write("\r\n\x1b[90m[agent exited]\x1b[0m\r\n", () => {
      window.selt.acknowledgePtyData({
        id,
        generation,
        windowGeneration,
        rendererGeneration,
        sequence: record.sequence,
      });
    });
  }
}

window.selt.onPtyModes(({ id, generation, bracketedPasteMode, modifierReporting, applicationCursor }) => {
  const pane = panes.get(id);
  if (!pane || pane.error || pane.generation !== generation) return;
  pane.view.setBracketedPasteMode(bracketedPasteMode);
  pane.view.setKeyboardMode({ modifierReporting, applicationCursor });
});

function handleSequencedPtyEvent(
  id: string,
  generation: number,
  windowGeneration: number,
  rendererGeneration: number,
  sequence: number,
  entry: { kind: "data"; data: string } | { kind: "exit"; code: number },
  allowErroredPane = false,
): void {
  const pane = panes.get(id);
  if (!pane || (!allowErroredPane && pane.error) || pane.generation !== generation) return;
  const result = pane.ptySequenceLedger.accept({ ...entry, sequence });
  if (result.kind === "duplicate") {
    // A replay/marker in one document is already rendered; acknowledge without re-rendering.
    window.selt.acknowledgePtyData({ id, generation, windowGeneration, rendererGeneration, sequence });
    return;
  }
  if (result.kind !== "accepted") return;
  renderAcceptedPtyRecords(pane, result.records, id, generation, windowGeneration, rendererGeneration);
}

window.selt.onPtyData(({ id, generation, windowGeneration, rendererGeneration, sequence, data }) => {
  handleSequencedPtyEvent(id, generation, windowGeneration, rendererGeneration, sequence, { kind: "data", data });
});

window.selt.onPtyExit(({ id, generation, windowGeneration, rendererGeneration, sequence, code }) => {
  handleSequencedPtyEvent(id, generation, windowGeneration, rendererGeneration, sequence, { kind: "exit", code }, true);
});

/** Lock the editor while a busy agent owns the displayed workspace.
 *  Source and candidate trees keep separate workspace IDs and write leases. */
function updateEditorLock(): void {
  if (!editorModule) return;
  const view = activeProjectId ? projectViews.get(activeProjectId) : undefined;
  if (!view) {
    activeEditor().setLocked(false);
    return;
  }
  const locked = [...panes.values()].some(
    (p) => p.busy && p.type === "agent" && !p.error && p.projectId === activeProjectId && p.workspaceId === view.workspace.id,
  );
  activeEditor().setLocked(locked);
}

window.selt.onFlushRequest(({ requestId, writerId, projectId, workspaceId }) => {
  const view = projectViews.get(projectId);
  if (!view || view.workspaceId !== workspaceId) {
    void window.selt.reportFlush(requestId, { ok: false, failed: ["project editor is unavailable"] }).catch(() => undefined);
    return;
  }
  if (!view.editorMgr) {
    void window.selt.reportFlush(requestId, { ok: true, failed: [] }).catch(() => undefined);
    return;
  }
  // Main awaits this report: a flush throw reports failure instead of withholding it.
  void view.editorMgr.flushAll(writerId).then(
    (result) => {
      void window.selt.reportFlush(requestId, result).catch(() => undefined);
    },
    () => {
      void window.selt.reportFlush(requestId, { ok: false, failed: ["could not save editor changes"] }).catch(() => undefined);
    },
  );
});

/** Editors that can hold dirty buffers for one project, or every project on quit. */
function editorsForUnsavedConfirm(projectId: string | null): EditorManagerInstance[] {
  if (projectId) {
    const view = projectViews.get(projectId);
    return view?.editorMgr ? [view.editorMgr] : [];
  }
  const editors: EditorManagerInstance[] = [];
  for (const view of projectViews.values()) {
    if (view.editorMgr) editors.push(view.editorMgr);
  }
  if (baseEditorInstance) editors.push(baseEditorInstance);
  return editors;
}

/** Save / Discard / Cancel for dirty buffers. Save reuses flushAll → file:save. */
async function confirmUnsavedEditors(projectId: string | null): Promise<UnsavedConfirmResult> {
  const editors = editorsForUnsavedConfirm(projectId);
  const dirty = editors.filter((editor) => editor.hasDirtyModels());
  const count = dirty.reduce((n, editor) => n + editor.dirtyCount(), 0);
  const decision = decideUnsavedClose(
    count > 0,
    count > 0 ? await showUnsavedConfirm("Unsaved changes", unsavedCloseMessage(count)) : null,
  );
  if (decision === "abort") return { ok: false, cancelled: true };
  if (decision === "save") {
    // Flush every editor, not just the prompt-time dirties: an editor
    // dirtied while the prompt was open must still be saved. Clean editors
    // are a no-op flush.
    const results = await Promise.all(editors.map((editor) => editor.flushAll()));
    const failed = results.flatMap((result) => result.failed);
    if (failed.length > 0) {
      toast(`could not save: ${failed.map((p) => pathBasename(p)).join(", ")}`, "error");
      return { ok: false, error: "could not save editor changes" };
    }
    if (editors.some((editor) => editor.hasDirtyModels())) {
      toast("files changed while saving; close again after reviewing the latest edits", "warning");
      return { ok: false, error: "files changed while saving" };
    }
    if (!(await Promise.all(editors.map((editor) => editor.flushDrafts()))).every(Boolean)) {
      return { ok: false, error: "could not update editor recovery copies" };
    }
  }
  return decision === "proceed"
    ? { ok: true, discardDraftTokens: editors.flatMap((editor) => editor.dirtyDraftTokens()) }
    : { ok: true };
}

window.selt.onEditorRecoveryRefresh(({ projectId, error }) => {
  const editors = editorsForUnsavedConfirm(projectId);
  toast(`Close cancelled: ${error}. Rechecking unsaved recovery copies.`, "error");
  void Promise.all(editors.map((editor) => editor.reprotectDrafts()));
});

window.selt.onUnsavedConfirm(({ requestId, projectId }) => {
  // Main awaits this report: a confirm throw reports failure instead of withholding it.
  void confirmUnsavedEditors(projectId).then(
    (result) => {
      void window.selt.reportUnsavedConfirm(requestId, result).catch(() => undefined);
    },
    () => {
      void window.selt.reportUnsavedConfirm(requestId, { ok: false, error: "could not confirm unsaved changes" }).catch(() => undefined);
    },
  );
});

function applyAppUpdateState(state: AppUpdateState): void {
  const show = state.status === "available" || state.status === "downloading" || state.status === "ready" || state.status === "error";
  btnAppUpdate.hidden = !show;
  btnAppUpdate.classList.toggle("ready", state.status === "ready");
  btnAppUpdate.classList.toggle("error", state.status === "error");
  if (!show) return;
  const label = appUpdateButtonLabel(state);
  btnAppUpdate.textContent = label.text;
  btnAppUpdate.title = label.title;
  btnAppUpdate.setAttribute("aria-label", label.title);
}

function appUpdateButtonLabel(
  state: Extract<AppUpdateState, { status: "available" | "downloading" | "ready" | "error" }>,
): { text: string; title: string } {
  switch (state.status) {
    case "available":
      return { text: "↑", title: `Selt ${state.version} is available (downloading…)` };
    case "downloading":
      return { text: `${state.percent}%`, title: `Downloading Selt ${state.version} (${state.percent}%)` };
    case "ready":
      return { text: "↑", title: `Restart to install Selt ${state.version}` };
    case "error":
      return { text: "!", title: `Could not check for updates: ${state.message}` };
  }
}

btnAppUpdate.addEventListener("click", () => {
  void window.selt.getUpdateState().then((state) => {
    if (state.status === "error") {
      void window.selt.checkUpdate().catch(() => undefined);
      return;
    }
    if (state.status === "ready") {
      void window.selt.installUpdate().then((res) => {
        if (!res.ok) toast(res.error ?? "could not install the update", "warning");
      }).catch((err) => toast(`could not install the update: ${(err as Error).message}`, "warning"));
      return;
    }
    if (state.status === "downloading" || state.status === "available") {
      toast(`Downloading Selt ${state.version}…`, "info");
      return;
    }
  }).catch(() => undefined);
});
window.selt.onUpdateState(applyAppUpdateState);
void window.selt.getUpdateState().then(applyAppUpdateState).catch(() => undefined);

window.selt.onBusy(({ instanceId, busy }) => {
  handleWorldlineBusy(
    { instanceId, busy },
    {
      paneById: (id) => panes.get(id),
      updatePaneTab,
      updateEditorLock,
      activePaneId: () => activeId,
      renderStatus,
    },
  );
  if (!busy) refreshTopbarBranch();
});

window.selt.onAgentStatus(({ terminalId, model, thinkingLevel, usage }) => {
  const pane = panes.get(terminalId);
  if (!pane) return;
  pane.model = model;
  pane.thinkingLevel = thinkingLevel;
  pane.usage = usage;
  if (activeId === terminalId) renderStatus(pane);
});

window.selt.onVerifyState(({ terminalId, verify }) => {
  const pane = panes.get(terminalId);
  if (!pane) return;
  pane.verify = verify;
  if (activeId === terminalId) checksPanel.syncContext();
  // Nudge only for failures the user hasn't seen: a fail/timeout that lands
  // while another pane is in front dots this tab until first view.
  if (verify.state === "fail" || verify.state === "timeout") {
    pane.verifyAttention = activeId !== terminalId;
  } else {
    pane.verifyAttention = false;
  }
  updatePaneTab(pane);
  if (activeId === terminalId) renderStatus(pane);
});

window.selt.onToolTarget((p) => {
  const view = projectViews.get(p.projectId);
  if (!view || view.workspace.id !== p.workspaceId) return;
  if (!prefs.current.autoOpenAgentFiles) return;
  const owner: ProjectWorkspaceRef = { projectId: p.projectId, workspaceId: p.workspaceId };
  // Boot race: before the editor chunk resolves, active-project targets queue
  // exactly like background ones — boot's post-import activation drains them.
  if (activeProjectId !== p.projectId || !editorModule) {
    // Background agent's file: queue it and open on return instead of dropping it.
    const queued = pendingToolTargets.get(p.projectId) ?? [];
    const at = queued.findIndex((t) => t.path === p.path);
    if (at !== -1) queued.splice(at, 1);
    queued.push({ path: p.path, workspaceId: p.workspaceId });
    while (queued.length > MAX_PENDING_TOOL_TARGETS) queued.shift();
    pendingToolTargets.set(p.projectId, queued);
    return;
  }
  void ensureProjectEditor(view).openFile(p.path, { preview: true, owner }).catch((err) => {
    toast(`could not open ${pathBasename(p.path)}: ${(err as Error).message}`, "error");
  });
});

const lastChangePush = new Map<string, { at: number; changedLines?: number[] }>();
/** In-flight large-change fetch epoch per path. A newer onFileChanged
 *  starts another fetch; stale results drop when the epoch no longer matches. */
const largeChangeEpoch = new Map<string, number>();
const MAX_LAST_CHANGE_PUSH = 500;
let changeEpochSeq = 0;
const changeKey = (owner: ProjectWorkspaceRef, path: string): string => `${owner.projectId}\u0000${owner.workspaceId}\u0000${path}`;

function fetchLargeChange(path: string, owner: ProjectWorkspaceRef, editor: EditorManagerInstance): void {
  if (!editor.hasFile(path, owner)) return;
  const key = changeKey(owner, path);
  const at = lastChangePush.get(key)?.at;
  const epoch = ++changeEpochSeq;
  largeChangeEpoch.set(key, epoch);
  void window.selt.openFile(path, owner).then((res) => {
    if (largeChangeEpoch.get(key) !== epoch) return;
    largeChangeEpoch.delete(key);
    const latest = lastChangePush.get(key);
    if (latest !== undefined && latest.at !== at) {
      fetchLargeChange(path, owner, editor);
      return;
    }
    if (projectViews.get(owner.projectId)?.editorMgr !== editor || !editor.hasFile(path, owner)) return;
    if (!res.ok) {
      toast(`could not refresh ${pathBasename(path)}: ${res.error}`, "warning");
      return;
    }
    if ("preview" in res) editor.refreshPreview(path, res.preview, res.version);
    else editor.updateContent(path, res.content, res.changedLines ?? latest?.changedLines);
  }).catch((err) => {
    if (largeChangeEpoch.get(key) !== epoch) return;
    largeChangeEpoch.delete(key);
    toast(`could not refresh ${pathBasename(path)}: ${(err as Error).message}`, "warning");
  });
}

window.selt.onFileChanged((p) => {
  const view = projectViews.get(p.projectId);
  if (!view) return;
  const owner: ProjectWorkspaceRef = { projectId: p.projectId, workspaceId: p.workspaceId };
  const key = changeKey(owner, p.path);
  const at = Date.now();
  lastChangePush.delete(key);
  lastChangePush.set(key, { at, changedLines: p.changedLines });
  evictOldest(lastChangePush, MAX_LAST_CHANGE_PUSH);
  activityPane.dropStaleAcceptMarks(p.path);
  if (p.content !== undefined && !previewKind(p.path)) {
    largeChangeEpoch.delete(key);
    if (view.editorMgr?.hasFile(p.path, owner)) view.editorMgr.updateContent(p.path, p.content, p.changedLines);
  } else {
    // Media (including text-based SVG) needs a new preview URL, not a model
    // update. Omitted text bytes use the same fetch. A newer change bumps the
    // epoch so a hung read cannot block the next push.
    if (view.editorMgr) fetchLargeChange(p.path, owner, view.editorMgr);
  }
  if (activeProjectId !== p.projectId || view.workspace.id !== p.workspaceId) return;
  explorer.handleDiskChange(p.path);
  // The open review stays in sync with the agent's writes.
  if (reviewView?.isVisible && reviewView.matchesPath(p.path) && reviewView.matchesOwner(owner)) void reviewView.refreshCurrent(p.content);
});

window.selt.onFileDeleted((p) => {
  const view = projectViews.get(p.projectId);
  if (!view) return;
  const owner: ProjectWorkspaceRef = { projectId: p.projectId, workspaceId: p.workspaceId };
  const key = changeKey(owner, p.path);
  lastChangePush.delete(key);
  largeChangeEpoch.delete(key);
  if (view.editorMgr?.hasFile(p.path, owner)) view.editorMgr.closeIfOpen(p.path);
  activityPane.dropStaleAcceptMarks(p.path);
  if (activeProjectId !== p.projectId || view.workspace.id !== p.workspaceId) return;
  explorer.handleDiskChange(p.path);
});

// A CLI `selt open` (main resolved the project/workspace and path).
window.selt.onEditorOpenFile((payload) => {
  void (async () => {
    // Wait for any deferred folder:opened apply queued behind the editor chunk
    // before resolving the newly opened project view.
    await ensureEditorModule();
    await openFileSmart(
      payload.path,
      false,
      { projectId: payload.projectId, workspaceId: payload.workspaceId },
      payload.line,
      payload.column,
    );
    if (payload.focus && activeProjectId === payload.projectId) activeEditor().focusEditor();
  })();
});

/**
 * The explorer marks agent-changed files. Main owns the modified list, so the
 * dot is derived from the same pushes that drive the Modified panel and can
 * never disagree with it. Only panes in the displayed workspace count:
 * source and candidate relative paths must not mark each other's files.
 */
function syncExplorerChanged(): void {
  const view = activeProjectId ? projectViews.get(activeProjectId) : undefined;
  if (!view) {
    explorer.setModifiedFiles([]);
    return;
  }
  explorer.setModifiedFiles(projectChangedPaths(panes.values(), activeProjectId, view.workspace.id));
}

// -------------------------------------------------------------- web preview --

/** Show one preview tab from the newest known state, creating the entry when absent. */
function showWebPreviewTab(view: ProjectView, previewId: string, url: string): void {
  previewProjects.set(previewId, view.id);
  // The manager pushes state before the open reply can land; share one map
  // so the tab starts from the newest known state either way.
  const state = previewStates.get(previewId) ?? {
    previewId,
    projectId: view.id,
    url,
    title: "",
    loading: true,
    errorCount: 0,
    inspecting: false,
    canSend: false,
  };
  previewStates.set(previewId, state);
  (view.editorMgr ?? ensureProjectEditor(view)).openWebPreview(state);
}

/** Open a localhost preview for the active project's selected workspace. */
function openWebPreview(rawUrl: string): void {
  const normalized = normalizePreviewUrl(rawUrl);
  if (!normalized.ok) {
    toast(normalized.error, "warning");
    return;
  }
  const view = activeProjectId ? projectViews.get(activeProjectId) : undefined;
  if (!view) {
    toast("Open a project first", "warning");
    return;
  }
  const owner: ProjectWorkspaceRef = { projectId: view.id, workspaceId: view.workspace.id };
  void window.selt.previewOpen(owner, normalized.url).then((result) => {
    if (!result.ok) {
      toast(result.error, "warning");
      return;
    }
    if (projectViews.get(view.id) !== view) return;
    showWebPreviewTab(view, result.previewId, result.url);
    layout.revealEditor();
  }).catch((error) => toast(`could not open the web preview: ${(error as Error).message}`, "warning"));
}

/** Deliver a staged selection to the active terminal (agent, CLI, or shell). */
async function sendPreviewSelection(previewId: string, note: string): Promise<WebPreviewSendResult> {
  const terminalId = activeId;
  if (!terminalId || !panes.has(terminalId)) {
    return { ok: false, attachedImage: false, error: "Select an active terminal first" };
  }
  try {
    return await window.selt.previewSendSelection(previewId, terminalId, note || undefined);
  } catch (error) {
    return { ok: false, attachedImage: false, error: (error as Error).message };
  }
}

window.selt.onPreviewState((state) => {
  previewStates.set(state.previewId, state);
  previewProjects.set(state.previewId, state.projectId);
  projectViews.get(state.projectId)?.editorMgr?.updateWebPreviewState(state);
});

// A CLI `selt preview` opened a main-side preview: show its tab.
window.selt.onPreviewOpenTab((payload) => {
  void (async () => {
    await ensureEditorModule();
    const view = projectViews.get(payload.projectId);
    if (!view) return;
    showWebPreviewTab(view, payload.previewId, payload.url);
    layout.revealEditor();
  })();
});

window.selt.onPreviewPicked((picked) => {
  const projectId = previewProjects.get(picked.previewId);
  if (projectId) projectViews.get(projectId)?.editorMgr?.showWebPreviewPicked(picked);
});

window.selt.onFolderOpened((e) => {
  if (!editorModule) {
    // Boot race: the editor chunk hasn't resolved yet, and activation builds
    // the project editor. Defer until it has — the generation guard inside
    // still drops pushes that went stale meanwhile.
    void ensureEditorModule().then(() => applyFolderOpened(e)).catch(() => undefined);
    return;
  }
  applyFolderOpened(e);
});

/** Apply a folder:opened push (activation, view, explorer, worldlines). */
function applyFolderOpened(e: FolderOpenedPayload): void {
  if (
    !Number.isSafeInteger(e.activationGeneration)
    || e.activationGeneration < 1
    || e.activationGeneration < latestProjectActivationGeneration
  ) return;
  if (appliedProjectFolder?.activationGeneration === e.activationGeneration
    && appliedProjectFolder.projectId === e.projectId) return;
  latestProjectActivationGeneration = e.activationGeneration;
  projectCwd = e.cwd;
  const projectId = e.projectId;
  let view = projectViews.get(projectId);
  if (!view) {
    view = createProjectView({ id: projectId, cwd: e.projectRoot, workspaceId: e.primaryWorkspaceId, needsLogin: e.needsLogin });
  } else {
    view.cwd = e.projectRoot;
    view.workspaceId = e.primaryWorkspaceId;
    view.needsLogin = e.needsLogin === true;
    view.editorMgr?.setProjectOpen(true, e.needsLogin);
  }
  if (view.workspace.id !== e.workspaceId || view.workspace.root !== e.cwd) quickOpen.onProjectChange();
  view.workspace = { id: e.workspaceId, root: e.cwd };
  projectTerminalTarget = e.terminal;
  projectRail.upsert(view);
  baseEditorInstance?.setProjectOpen(true);
  setActiveProject(view.id);
  explorer.setProject(projectId, e.cwd, e.workspaceId, e.workspaceId !== e.primaryWorkspaceId);
  // setProject clears change marks (they are project-relative), and it runs
  // after setActiveProject, so the marks must be re-pushed here.
  syncExplorerChanged();
  reviewView?.resetForProject();
  refreshMine(projectId);
  activateProjectPane();
  timelinePane.resetForProject();
  timelinePane.renderTimeline();
  hydrateWorldlines(projectId);
  scheduleProjectTestCommandRefresh(projectId);
  appliedProjectFolder = e;
}

window.selt.onLoginHint((e) => {
  for (const view of projectViews.values()) {
    view.needsLogin = e.needsLogin === true;
    view.editorMgr?.setProjectOpen(true, e.needsLogin);
  }
  layout.syncEditorMinimizedForProject();
});

// ---------------------------------------------------------- worldlines ----

window.selt.onWorldlineRunsChanged(({ terminalId }) => {
  const pane = panes.get(terminalId);
  if (!pane) return;
  pane.runs = null;
  loadRuns(pane);
});

// A promotion opens its primary terminal: bring it to the front.
window.selt.onPromotionOpened(({ terminalId }) => {
  activatePaneWhenReady(terminalId);
});

window.selt.onWorldlineUpdate((event) => {
  if (!worldlineEventBelongsToProject(activeProjectId, event)) return;
  const { summary } = event;
  worldlinesView.upsert(summary);
  // Badges: the terminal tab and every editor tab under the candidate root.
  if (summary.terminalId) {
    const pane = panes.get(summary.terminalId);
    if (pane) updatePaneTab(pane);
  }
  activeEditor().refreshBadges();
  updateEditorLock();
});

window.selt.onWorldlineRemoved((event) => {
  applyWorldlineRemoval(activeProjectId, event, panes.values(), worldlineProjectEffects());
});

window.selt.onEvidenceUpdate((event) => {
  if (!worldlineEventBelongsToProject(activeProjectId, event)) return;
  worldlinesView.upsertEvidence(event.summary);
});

window.selt.onInstances((list: InstanceSummary[]) => {
  // Fence a queued roster push for a generation that is already closing.
  // A higher generation is a new life of the same id.
  const incoming = list;
  list = incoming.filter((instance) => {
    const fence = closingPanes.get(instance.id);
    if (!fence) return true;
    if (instance.generation > fence.generation) {
      closingPanes.delete(instance.id);
      return true;
    }
    return false;
  });
  for (const [id] of [...closingPanes]) {
    if (!incoming.some((instance) => instance.id === id)) closingPanes.delete(id);
  }
  const liveIds = new Set(list.map((inst) => inst.id));

  let prunedPane = false;
  let successor: Pane | undefined;
  for (const [id, pane] of [...panes.entries()]) {
    if (liveIds.has(id)) continue;
    const wasActive = activeId === id;
    const next = wasActive ? nextOpenPane(pane) : undefined;
    disposePane(pane);
    prunedPane = true;
    if (wasActive) {
      successor = next;
      activeId = next?.instanceId ?? null;
    }
  }
  // A pruned pane takes its changed-file contributions with it.
  if (prunedPane) {
    syncExplorerChanged();
  }

  handleWorldlineInstances(list, {
    paneById: (instanceId) => panes.get(instanceId),
    createPane: (instanceId) => createPaneShell(instanceId),
    updatePaneTab,
    setEngine: (pane, engine) => pane.view.setEngine(engine),
    onProjectDiscovered: (pane, summary) => {
      const projectId = pane.projectId;
      if (projectId && !projectViews.has(projectId) && summary.cwd) {
        // The project view is created lazily; projectList resolves it. The next
        // sync retries when this one fails, so the rejection stays silent.
        void window.selt.projectList().then((list) => {
          const project = list.find((p) => p.id === projectId);
          if (project && !projectViews.has(project.id)) createProjectView(project);
        }).catch(() => undefined);
      }
    },
  });
  for (const inst of list) {
    const pane = panes.get(inst.id);
    if (pane) applyTerminalGeneration(pane, inst.generation);
  }
  syncPaneVisibility();
  if (pendingActivateId) {
    const pane = panes.get(pendingActivateId);
    if (pane && !pane.exited && (pane.projectId === activeProjectId || pane.projectId === null)) {
      activatePane(pendingActivateId);
    }
  } else if (successor) {
    activatePane(successor.instanceId);
  } else {
    const current = activeId ? panes.get(activeId) : undefined;
    if (!current || current.projectId !== activeProjectId) activateProjectPane();
  }
  const activePane = activeId ? panes.get(activeId) : undefined;
  if (activePane) renderStatus(activePane);
  updateEditorLock();
  // The pane shells, xterm instances, tabs, and project bindings now exist;
  // only this explicit per-terminal handshake opens main's egress gate.
  for (const inst of list) {
    const pane = panes.get(inst.id);
    if (pane) signalTerminalHydrated(pane);
  }
});

// ---------------------------------------------------------------- startup --

function removeSplash(): void {
  document.getElementById("splash")?.remove();
}

// Remove the splash. Do not leave the user on it when the terminal never appears.
setTimeout(removeSplash, 10000);

async function boot(attempt = 0): Promise<void> {
  layout.restore();
  // The editor chunk has been loading since module start. Finish it in
  // parallel with the project list, then attach Monaco.
  const editorReady = ensureEditorModule();

  try {
    // Build the project tab bar; the active project owns the initial view.
    const projects = await window.selt.projectList();
    for (const project of projects) {
      if (Number.isSafeInteger(project.activationGeneration)) {
        latestProjectActivationGeneration = Math.max(latestProjectActivationGeneration, project.activationGeneration);
      }
      createProjectView(project);
      if (project.active) activeProjectId = project.id;
    }
    await editorReady;
    setActiveProject(activeProjectId);
    const bootView = activeProjectId ? projectViews.get(activeProjectId) : undefined;
    if (bootView) {
      projectCwd = bootView.cwd;
      explorer.setProject(bootView.id, bootView.workspace.root, bootView.workspace.id, bootView.workspace.id !== bootView.workspaceId);
    }

    const instances = await window.selt.getInstances();
    // Zero terminals is valid: the user may have closed the project's last
    // tab before quitting. Keep the project UI usable so they can add one.
    for (const inst of instances) {
      if (!panes.has(inst.id)) createPaneShell(inst.id);
      const pane = panes.get(inst.id);
      if (pane) {
        applyTerminalGeneration(pane, inst.generation);
        applyInstanceSummary(pane, inst, { setEngine: (target, engine) => target.view.setEngine(engine) });
        updatePaneTab(pane);
      }
    }
    // Panes are created visible; hide other projects' panes now that
    // every projectId is assigned (setActiveProject ran while empty).
    syncPaneVisibility();
    // setActiveProject ran before the instance list arrived, so the panes had
    // no modified state yet. Recompute now that each pane carries its list.
    syncExplorerChanged();
    updateEditorLock();
    // Hydrate every pane only after all terminal shells and their project
    // bindings have been constructed for this renderer document.
    for (const inst of instances) {
      const pane = panes.get(inst.id);
      if (pane) signalTerminalHydrated(pane);
    }
    if (instances.length === 0) {
      window.selt.readyTerminal("renderer", 1);
    }
    removeSplash();
    // Keep the project that was active before quit (from projectList.active),
    // not the first instance's project — that second override was the
    // "reopens on second tab" bug.
    const bootProjectId = activeProjectId ?? instances[0]?.projectId;
    if (bootProjectId && projectViews.has(bootProjectId) && bootProjectId !== activeProjectId) {
      setActiveProject(bootProjectId);
    }
    if (bootProjectId && projectViews.has(bootProjectId)) await enterProject(bootProjectId);
    else activateProjectPane();
    // Worldlines: rebuild the panel from the live list (push events keep it
    // current after this). Project-tree test detect follows hydration so
    // unlabeled pane clears do not wipe the one cache.
    hydrateWorldlines(activeProjectId);
    scheduleProjectTestCommandRefresh(activeProjectId);
  } catch (err) {
    if (attempt < 2) {
      setTimeout(() => void boot(attempt + 1), 250 * (2 ** attempt));
      return;
    }
    toast(`could not start: ${(err as Error).message}`, "error");
    removeSplash();
  }
}

void boot();
