/**
 * Monaco editor (the same editor VS Code uses) wrapped with tab management.
 *
 * The editor is a *live viewer*: content is driven by the file watcher in the
 * main process, so whatever the agent writes/edits on disk shows up here in
 * real time. Candidate files and snapshots stay read-only. Source files are
 * locked while the agent is streaming; when idle you can edit and save with Cmd+S.
 */
import * as monaco from "./monaco";
import { canonicalizePath } from "../shared/canonical-path";
import { previewMediaUrl, type PreviewKind } from "../shared/preview-media";
import { ImagePreview, type ImagePreviewState } from "./image-preview";
import { WebPreviewPane } from "./web-preview";
import { cssFontFamily, pathBasename, type ProjectWorkspaceRef, type ThemeId, type EditorFileResult, type WebPreviewPickedElement, type WebPreviewSendResult, type WebPreviewState } from "../shared/types";
import { decideUnsavedClose, unsavedCloseMessage } from "../shared/unsaved-close";
import { languageForPath } from "./editor-language";
import { EditorDraftCheckpoint } from "./editor-draft";
import { changedLinesInAfter } from "../shared/line-diff";
import { copyText, showConfirm, showUnsavedConfirm, toast } from "./components/modals";
import { applyEmptyStateShortcutHints } from "./settings-shortcuts";
import { showContextMenu, closeContextMenu } from "./components/context-menu";
import { THEME_TOKENS } from "./theme-tokens.gen";

/** Monaco token rules take bare hex; the generated tokens carry the `#`. */
function bare(hex: string): string {
  return hex.slice(1);
}

// Both custom themes are defined at import time: the editor constructor
// references "termina-dark" before applyMonacoTheme ever runs, and an
// undefined theme silently falls back to stock vs-dark. Colors read the
// generated styles.css tokens; the few remaining literals are hues with no
// token counterpart (each used exactly once).
const darkTokens = THEME_TOKENS.dark;
monaco.editor.defineTheme("termina-dark", {
  base: "vs-dark",
  inherit: true,
  rules: [
    { token: "comment", foreground: "5c6778", fontStyle: "italic" },
    { token: "string", foreground: bare(darkTokens.green) },
    { token: "keyword", foreground: bare(darkTokens.yellow) },
    { token: "number", foreground: bare(darkTokens.orange) },
    { token: "regexp", foreground: bare(darkTokens.purple) },
    { token: "type", foreground: bare(darkTokens.accent) },
    { token: "class", foreground: bare(darkTokens.accent) },
    { token: "function", foreground: bare(darkTokens.purple) },
    { token: "identifier", foreground: bare(darkTokens.text) },
    { token: "delimiter", foreground: bare(darkTokens.textDim) },
    { token: "tag", foreground: bare(darkTokens.red) },
    { token: "attribute.name", foreground: bare(darkTokens.yellow) },
    { token: "attribute.value", foreground: bare(darkTokens.green) },
  ],
  colors: {
    "editor.background": darkTokens.bg,
    "editor.foreground": darkTokens.text,
    "editor.lineHighlightBackground": "#12161e",
    "editor.lineHighlightBorder": "#00000000",
    "editor.selectionBackground": darkTokens.selection,
    "editorCursor.foreground": darkTokens.accent,
    "editorLineNumber.foreground": "#444d5d",
    "editorLineNumber.activeForeground": darkTokens.textDim,
    "editorWidget.background": darkTokens.bgPanel,
    "editorSuggestWidget.background": darkTokens.bgPanel,
    "editorHoverWidget.background": darkTokens.bgPanel,
    "minimap.background": darkTokens.bg,
  },
});

const atomTokens = THEME_TOKENS.atom;
monaco.editor.defineTheme("termina-atom", {
  base: "vs-dark",
  inherit: true,
  rules: [
    { token: "comment", foreground: bare(atomTokens.textDim), fontStyle: "italic" },
    { token: "string", foreground: bare(atomTokens.green) },
    { token: "keyword", foreground: bare(atomTokens.purple) },
    { token: "number", foreground: bare(atomTokens.orange) },
    { token: "regexp", foreground: "56b6c2" },
    { token: "type", foreground: bare(atomTokens.yellow) },
    { token: "class", foreground: bare(atomTokens.yellow) },
    { token: "function", foreground: bare(atomTokens.accent) },
    { token: "identifier", foreground: bare(atomTokens.text) },
    { token: "delimiter", foreground: bare(atomTokens.text) },
    { token: "tag", foreground: bare(atomTokens.red) },
    { token: "attribute.name", foreground: bare(atomTokens.orange) },
    { token: "attribute.value", foreground: bare(atomTokens.green) },
  ],
  colors: {
    "editor.background": atomTokens.bg,
    "editor.foreground": atomTokens.text,
    "editor.lineHighlightBackground": "#0e131c",
    "editor.lineHighlightBorder": "#00000000",
    "editor.selectionBackground": atomTokens.selection,
    "editorCursor.foreground": atomTokens.accent,
    "editorLineNumber.foreground": "#475266",
    "editorLineNumber.activeForeground": atomTokens.text,
    "editorWidget.background": atomTokens.bgPanel,
    "editorSuggestWidget.background": atomTokens.bgPanel,
    "editorHoverWidget.background": atomTokens.bgPanel,
    "minimap.background": atomTokens.bg,
  },
});

const lightTokens = THEME_TOKENS.light;
monaco.editor.defineTheme("termina-light", {
  base: "vs",
  inherit: true,
  rules: [
    { token: "comment", foreground: "8b94a5", fontStyle: "italic" },
    { token: "string", foreground: "257a3c" },
    { token: "keyword", foreground: "892ca0" },
    { token: "number", foreground: "c44a14" },
    { token: "regexp", foreground: "0e7490" },
    { token: "type", foreground: "9a5a04" },
    { token: "class", foreground: "9a5a04" },
    { token: "function", foreground: "1d5bd6" },
    { token: "identifier", foreground: bare(lightTokens.text) },
    { token: "delimiter", foreground: bare(lightTokens.textDim) },
    { token: "tag", foreground: bare(lightTokens.red) },
    { token: "attribute.name", foreground: "9a5a04" },
    { token: "attribute.value", foreground: "257a3c" },
  ],
  colors: {
    "editor.background": lightTokens.bg,
    "editor.foreground": lightTokens.text,
    "editor.lineHighlightBackground": "#f4f6f9",
    "editor.lineHighlightBorder": "#00000000",
    "editor.selectionBackground": lightTokens.selection,
    "editorCursor.foreground": lightTokens.accent,
    "editorLineNumber.foreground": "#8b94a5",
    "editorLineNumber.activeForeground": lightTokens.text,
    "editorWidget.background": lightTokens.bgPanel,
    "editorSuggestWidget.background": lightTokens.bgPanel,
    "editorHoverWidget.background": lightTokens.bgPanel,
    "minimap.background": lightTokens.bg,
  },
});

export function applyMonacoTheme(theme: ThemeId): void {
  monaco.editor.setTheme(
    theme === "light" ? "termina-light" : theme === "high-contrast" ? "hc-black" : theme === "atom" ? "termina-atom" : "termina-dark",
  );
}

interface SharedModelEntry {
  model: monaco.editor.ITextModel;
  refs: number;
}

/** Monaco models are global by URI; tabs are owned by each project editor.
 *  Scoped by project so the same absolute path open in two projects never
 *  shares dirty/conflict/decoration state. */
const sharedFileModels = new Map<string, SharedModelEntry>();

function acquireSharedFileModel(
  path: string,
  owner?: ProjectWorkspaceRef | null,
): { model: monaco.editor.ITextModel; release: () => void } {
  const baseUri = monaco.Uri.file(path);
  const scope = owner?.projectId ?? "";
  const uri = scope ? baseUri.with({ query: `project=${encodeURIComponent(scope)}` }) : baseUri;
  const uriKey = uri.toString();
  let entry = sharedFileModels.get(uriKey);
  if (!entry || entry.model.isDisposed()) {
    if (entry) sharedFileModels.delete(uriKey);
    let model = monaco.editor.getModel(uri);
    if (!model || model.isDisposed()) model = monaco.editor.createModel("", languageForPath(path), uri);
    entry = { model, refs: 0 };
    sharedFileModels.set(uriKey, entry);
  }
  entry.refs++;
  let released = false;
  return {
    model: entry.model,
    release: () => {
      if (released) return;
      released = true;
      const current = sharedFileModels.get(uriKey);
      if (!current || current.model !== entry!.model) return;
      current.refs = Math.max(0, current.refs - 1);
      if (current.refs === 0) {
        sharedFileModels.delete(uriKey);
        if (!current.model.isDisposed()) current.model.dispose();
      }
    },
  };
}

interface TextTab {
  key: string;
  media: null;
  readOnly: boolean;
  model: monaco.editor.ITextModel;
  owner: ProjectWorkspaceRef | null;
  releaseModel: () => void;
  contentListener: monaco.IDisposable | null;
  dom: HTMLElement;
  dirtyDot: HTMLElement;
  savedVersionId: number;
  draftRecovery: EditorDraftCheckpoint | null;
  recoveryDiskError: string | null;
  recoverySaveBlocked: boolean;
  changeDecorations: string[];
  agentRevealLine: number | null;
}

interface MediaTab {
  key: string;
  media: { kind: PreviewKind; version: number };
  imageState?: ImagePreviewState;
  owner: ProjectWorkspaceRef | null;
  dom: HTMLElement;
  dirtyDot: HTMLElement;
}

/** A live localhost preview: the native page lives in main, this tab only
 *  tracks its identity and owns the toolbar/measurement surface. */
interface WebPreviewTab {
  key: string;
  media: null;
  webPreview: { previewId: string; url: string; title: string };
  owner: ProjectWorkspaceRef | null;
  dom: HTMLElement;
  dirtyDot: HTMLElement;
}

type OpenTab = TextTab | MediaTab | WebPreviewTab;

function isTextTab(tab: OpenTab): tab is TextTab {
  return "model" in tab;
}

function isMediaTab(tab: OpenTab): tab is MediaTab {
  return tab.media !== null;
}

function isWebPreviewTab(tab: OpenTab): tab is WebPreviewTab {
  return "webPreview" in tab;
}

/** Compact tab label for a preview without a page title yet. */
function webPreviewLabel(url: string): string {
  try {
    return new URL(url).host || "web preview";
  } catch {
    return "web preview";
  }
}

const AGENT_CHANGE_DECO: monaco.editor.IModelDecorationOptions = {
  isWholeLine: true,
  className: "agent-change-line",
  linesDecorationsClassName: "agent-change-gutter",
  stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
};

export class EditorManager {
  private editor: monaco.editor.IStandaloneCodeEditor;
  private disposed = false;
  private tabs = new Map<string, OpenTab>();
  private order: string[] = [];
  private activeKey: string | null = null;
  private tabsEl: HTMLElement;
  private emptyEl: HTMLElement;
  private emptyWelcome: HTMLElement | null;
  private emptyLogin: HTMLElement | null;
  private emptyOpenBtn: HTMLElement | null;
  private projectOpen = false;
  /** True when the empty pane should tell the user to log in in the terminal. */
  private needsLogin = false;
  /** The single replaceable preview tab (VS Code style). */
  private previewKey: string | null = null;
  /** Opens in flight, keyed by the requested path, so a second click waits. */
  private opening = new Map<string, Promise<string>>();
  private creating = new Map<string, Promise<string>>();
  private editorContainer: HTMLElement;
  private previewEl: HTMLElement;
  private webPreviewEl: HTMLElement;
  private readonly webPreviewPane: WebPreviewPane;
  /** Last main-owned state per preview, so switching tabs restores it. */
  private readonly webPreviewStates = new Map<string, WebPreviewState>();
  /** Staged inspector picks per preview, shown when their tab is active. */
  private readonly webPreviewPicked = new Map<string, WebPreviewPickedElement>();
  private imagePreview: ImagePreview | null = null;
  /** Tab keys with unsaved user edits. */
  private userDirty = new Set<string>();
  /** Dirty tabs whose file was deleted on disk (kept open for an explicit save-or-discard). */
  private deletedOnDisk = new Set<string>();
  /** True while a workspace agent is running (models stay read-only). */
  private locked = false;
  /** Fired when a disk write reaches a model with unsaved user edits. */
  onConflict: (path: string) => void = () => {};
  /** Fired after a file or snapshot tab is shown. */
  onFileOpened: () => void = () => {};
  /** Fired when the last tab closes. */
  onBecameEmpty: () => void = () => {};
  /** Tear down the native view when its preview tab closes. */
  onCloseWebPreview: (previewId: string) => void = (previewId) => {
    void window.termina.previewClose(previewId).catch(() => undefined);
  };
  /** Deliver a staged inspector selection to the active terminal. */
  onSendWebPreviewSelection: (previewId: string, note: string) => Promise<WebPreviewSendResult> = async () => ({
    ok: false,
    attachedImage: false,
    error: "No active terminal is available",
  });
  /** The candidate label of a path ("A"/"B"), or null (worldline badge). */
  tabBadge: (path: string) => "A" | "B" | null = () => null;
  /** The opened project root, for Copy Relative Path (null when unknown). */
  projectRootProvider: () => string | null = () => null;
  /** The project/workspace owner for renderer-originated file mutations. */
  ownerProvider: () => ProjectWorkspaceRef | null = () => null;

  constructor(container: HTMLElement, tabsEl: HTMLElement, emptyEl: HTMLElement, projectOpen = false, needsLogin = false) {
    this.tabsEl = tabsEl;
    this.emptyEl = emptyEl;
    this.emptyWelcome = emptyEl.querySelector<HTMLElement>(".empty-welcome");
    this.emptyLogin = emptyEl.querySelector<HTMLElement>(".empty-login");
    this.emptyOpenBtn = emptyEl.querySelector<HTMLElement>(".empty-open-folder");
    applyEmptyStateShortcutHints(emptyEl);
    this.projectOpen = projectOpen;
    this.needsLogin = projectOpen && needsLogin;
    this.editorContainer = container;
    this.previewEl = document.createElement("div");
    this.previewEl.className = "editor-preview";
    this.previewEl.hidden = true;
    container.insertAdjacentElement("afterend", this.previewEl);

    this.webPreviewEl = document.createElement("div");
    this.webPreviewEl.className = "editor-web-preview";
    this.webPreviewEl.hidden = true;
    this.previewEl.insertAdjacentElement("afterend", this.webPreviewEl);
    this.webPreviewPane = new WebPreviewPane({
      onNavigate: (previewId, url) => {
        void window.termina.previewNavigate(previewId, url).then((result) => {
          if (!result.ok) toast(result.error ?? "could not load the preview", "warning");
        }).catch((error) => toast(`could not load the preview: ${(error as Error).message}`, "warning"));
      },
      onReload: (previewId) => {
        void window.termina.previewReload(previewId).then((result) => {
          if (!result.ok) toast(result.error ?? "could not reload the preview", "warning");
        }).catch(() => undefined);
      },
      onSetInspect: (previewId, enabled) => {
        void window.termina.previewSetInspect(previewId, enabled).then((result) => {
          if (!result.ok) toast(result.error ?? "could not toggle the inspector", "warning");
        }).catch(() => undefined);
      },
      onSetBounds: (previewId, bounds) => {
        void window.termina.previewSetBounds(previewId, bounds).catch(() => undefined);
      },
      onSendSelection: (previewId, note) => this.onSendWebPreviewSelection(previewId, note),
    });
    this.webPreviewEl.append(this.webPreviewPane.element);

    this.editor = monaco.editor.create(container, {
      theme: "termina-dark",
      fontSize: 13,
      fontFamily: cssFontFamily(""),
      minimap: { enabled: true },
      scrollBeyondLastLine: false,
      automaticLayout: false,
      readOnly: false,
      tabSize: 2,
      wordWrap: "off",
      renderWhitespace: "selection",
      glyphMargin: false,
      stickyScroll: { enabled: false },
    });
    try {
      this.layoutObserver = new ResizeObserver(() => {
        if (this.layoutRaf) return;
        this.layoutRaf = requestAnimationFrame(() => {
          this.layoutRaf = 0;
          if (!this.disposed) this.editor.layout();
        });
      });
      this.layoutObserver.observe(container);
    } catch {
      /* ResizeObserver unavailable in minimal test DOM */
    }

    this.editor.onDidChangeModel(() => {
      this.syncEmptyState();
      // Timeline snapshots are read-only views of the past.
      this.updateReadOnly();
    });
    this.syncEmptyState();
  }

  private layoutObserver: ResizeObserver | null = null;
  private layoutRaf = 0;

  /** Lock or unlock the editor while a workspace agent writes. */
  setLocked(locked: boolean): void {
    this.locked = locked;
    this.updateReadOnly();
  }

  setTheme(theme: ThemeId): void {
    applyMonacoTheme(theme);
  }

  setFontSize(size: number): void {
    this.editor.updateOptions({ fontSize: size });
  }

  setMinimap(enabled: boolean): void {
    this.editor.updateOptions({ minimap: { enabled } });
  }

  setFontFamily(family: string): void {
    this.editor.updateOptions({ fontFamily: cssFontFamily(family) });
  }

  setWordWrap(enabled: boolean): void {
    this.editor.updateOptions({ wordWrap: enabled ? "on" : "off" });
  }

  /** File access comes from main and survives agent unlocks and tab switches. */
  private updateReadOnly(): void {
    const tab = this.activeKey ? this.tabs.get(this.activeKey) : undefined;
    this.editor.updateOptions({ readOnly: this.locked || this.isTimelineActive() || !!(tab && isTextTab(tab) && tab.readOnly) });
  }

  /** Called when a project folder is opened or closed. */
  setProjectOpen(open: boolean, needsLogin = false): void {
    this.projectOpen = open;
    this.needsLogin = open && needsLogin;
    this.syncEmptyState();
  }

  private syncEmptyState(): void {
    const noTabs = this.order.length === 0;
    const showWelcome = !this.projectOpen && noTabs;
    const showLogin = this.projectOpen && this.needsLogin && noTabs;
    this.emptyEl.hidden = !(showWelcome || showLogin);
    if (this.emptyWelcome) this.emptyWelcome.hidden = !showWelcome;
    if (this.emptyLogin) this.emptyLogin.hidden = !showLogin;
    if (this.emptyOpenBtn) this.emptyOpenBtn.hidden = !showWelcome;
  }

  /**
   * Open or focus a file. Fetch content from main when the model has none.
   * With preview: true the tab is a replaceable preview (VS Code style) — a
   * new preview replaces the previous one; editing or preview: false pins it.
   */
  async openFile(path: string, opts: { preview?: boolean; owner?: ProjectWorkspaceRef; line?: number; column?: number } = {}): Promise<void> {
    const preview = opts.preview ?? true;
    const owner = opts.owner ?? this.ownerProvider();
    if (!owner) throw new Error("file owner is unavailable");
    let key = canonicalizePath(path);
    const existing = this.tabs.get(key);
    if (existing) {
      // Pin the preview when explicitly requested (for example double-click).
      if (!preview && this.previewKey === key) this.pinPreview();
      this.onFileOpened();
      this.activate(key);
      if (typeof opts.line === "number" && opts.line > 0 && isTextTab(existing)) {
        this.revealPosition(opts.line, opts.column);
      }
      return;
    }
    const pending = this.opening.get(key);
    if (pending) {
      const openedKey = await pending;
      const opened = this.tabs.get(openedKey);
      if (!opened) return;
      // A double-click can arrive while the single-click read is in flight.
      // Share the read, but do not discard the second request's pin or location.
      if (!preview && this.previewKey === openedKey) this.pinPreview();
      this.activate(openedKey);
      if (typeof opts.line === "number" && opts.line > 0 && isTextTab(opened)) {
        this.revealPosition(opts.line, opts.column);
      }
      return;
    }
    const run = this.openFileNow(path, key, preview, owner, opts.line, opts.column);
    this.opening.set(key, run);
    try {
      await run;
    } finally {
      if (this.opening.get(key) === run) this.opening.delete(key);
    }
  }

  private async openFileNow(
    path: string,
    key: string,
    preview: boolean,
    owner: ProjectWorkspaceRef,
    line: number | undefined,
    column: number | undefined,
  ): Promise<string> {
    const replacing = preview && this.previewKey && this.previewKey !== key ? this.previewKey : null;
    const res = await window.termina.openFile(path, owner, "editor");
    if (!res.ok) throw new Error(res.error);
    if (this.disposed) throw new Error("editor is closed");
    const resolvedPath = canonicalizePath(res.path);
    key = resolvedPath;
    if (this.tabs.has(key)) {
      if (!preview && this.previewKey === key) this.pinPreview();
      this.activate(key);
      this.onFileOpened();
      if (typeof line === "number" && line > 0) this.revealPosition(line, column);
      return key;
    }
    const pending = this.creating.get(key);
    if (pending) {
      await pending;
      if (!preview && this.previewKey === key) this.pinPreview();
      this.activate(key);
      if (typeof line === "number" && line > 0) this.revealPosition(line, column);
      return key;
    }
    const run = this.createFileTab(key, preview, owner, res, replacing, line, column);
    this.creating.set(key, run);
    try {
      return await run;
    } finally {
      if (this.creating.get(key) === run) this.creating.delete(key);
    }
  }

  /** Only a new canonical model acquires recovery access; aliases reuse it. */
  private async createFileTab(
    key: string, preview: boolean, owner: ProjectWorkspaceRef,
    res: Extract<EditorFileResult, { ok: true }>, replacing: string | null,
    line?: number, column?: number,
  ): Promise<string> {
    if ("preview" in res) {
      const tab = this.makeTab(key, owner, { media: { kind: res.preview, version: res.version } });
      if (preview) {
        this.previewKey = key;
        tab.dom.classList.add("preview");
      }
      this.tabs.set(key, tab);
      this.order.push(key);
      if (replacing && this.tabs.has(replacing)) this.closeTab(replacing);
      this.renderTabs();
      this.activate(key);
      this.onFileOpened();
      return key;
    }
    const access = await window.termina.claimEditorDraft(key, owner, crypto.randomUUID());
    if (!access.ok) throw new Error(access.error);
    if (this.disposed) {
      void window.termina.releaseEditorDraft(access.token, owner).catch(() => undefined);
      throw new Error("editor is closed");
    }
    const lease = acquireSharedFileModel(key, owner);
    const model = lease.model;
    const tab = this.makeTab(key, owner, { model, releaseModel: lease.release, readOnly: res.readOnly });
    if (!isTextTab(tab)) {
      lease.release();
      throw new Error("text file did not create a text tab");
    }
    let recoveryWarned = false;
    tab.draftRecovery = new EditorDraftCheckpoint(access.token, access.revision, owner, {
      checkpoint: (token, revision, content, ref) => window.termina.checkpointEditorDraft(token, revision, content, ref),
      status: (state, error) => {
        if (this.disposed || this.tabs.get(tab.key) !== tab) return;
        tab.dirtyDot.title = state === "saved" ? "Recovery copy saved; project file is still unsaved"
          : state === "pending" ? "Recovery copy pending; the latest edits are not yet protected"
            : `Recovery copy unavailable: ${error}`;
        tab.dirtyDot.dataset.recovery = state;
        if (state === "failed" && !recoveryWarned) {
          recoveryWarned = true;
          toast(`could not protect unsaved edits in ${pathBasename(tab.key)}: ${error}`, "error");
        } else if (state === "saved") recoveryWarned = false;
      },
    }, 300);
    if (preview) {
      this.previewKey = key;
      tab.dom.classList.add("preview");
    }
    tab.contentListener = model.onDidChangeContent((e) => {
      if (e.isFlush) return;
      this.clearAgentChanges(tab.key);
      if (this.previewKey === tab.key) this.pinPreview();
      this.syncDirty(tab);
    });
    this.tabs.set(key, tab);
    this.order.push(key);
    if (replacing && this.tabs.has(replacing)) this.closeTab(replacing);
    this.renderTabs();
    this.syncEmptyState();

    const initialVersionId = model.getAlternativeVersionId();
    if (model.getAlternativeVersionId() === initialVersionId) {
      model.setValue(res.content);
      tab.savedVersionId = model.getAlternativeVersionId();
      if (res.changedLines && res.changedLines.length > 0) {
        this.paintAgentChanges(tab, res.changedLines);
        tab.agentRevealLine = res.changedLines[0];
      } else {
        tab.agentRevealLine = null;
      }
    }
    tab.recoveryDiskError = res.recoveryDiskError ?? null;
    tab.recoverySaveBlocked = res.recoverySaveBlocked ?? false;
    if (res.recoveredDraft !== undefined) {
      if (res.deleted || res.recoveryDiskError || res.recoveredDraft !== res.content) {
        model.setValue(res.recoveredDraft);
        this.syncDirty(tab);
        if (this.previewKey === key) this.pinPreview();
        tab.dom.classList.add("conflict");
        tab.dom.title = `${key} — recovered unsaved draft; ${res.recoveryDiskError ?? "review the current file before saving"}`;
        if (res.deleted) {
          this.deletedOnDisk.add(key);
          tab.dom.classList.add("deleted");
        }
        toast(`Recovered unsaved edits in ${pathBasename(key)}${res.deleted ? " (file deleted on disk)" : " — review before saving"}`, "warning");
      } else {
        tab.draftRecovery.update(null);
      }
    }
    this.activate(key);
    this.onFileOpened();
    if (typeof line === "number" && line > 0) {
      this.revealPosition(line, column);
    }
    return key;
  }

  hasFile(path: string, owner?: ProjectWorkspaceRef): boolean {
    const key = this.resolveKey(path);
    if (key === null) return false;
    if (!owner) return true;
    const tab = this.tabs.get(key);
    return tab?.owner?.projectId === owner.projectId && tab.owner.workspaceId === owner.workspaceId;
  }

  /** Recover only paths that main still attributes to this project's live workspaces. */
  async restoreDrafts(projectId: string): Promise<void> {
    const result = await window.termina.getEditorDrafts(projectId);
    if (!result.ok) throw new Error(result.error ?? "recovery copies could not be read");
    const failures: string[] = result.error ? [result.error] : [];
    for (const file of result.files) {
      if (this.disposed) return;
      try {
        await this.openFile(file.path, { preview: false, owner: file.owner });
      } catch (error) {
        failures.push(`${file.path}: ${(error as Error).message}`);
      }
    }
    if (!this.disposed && failures.length) throw new Error(failures.join("; "));
  }

  /** Wait for the current recovery copies, without saving project files. */
  async flushDrafts(): Promise<boolean> {
    const results = await Promise.all([...this.tabs.values()].filter(isTextTab).map((tab) => tab.draftRecovery?.flush() ?? true));
    return results.every(Boolean);
  }

  /** Explicit Discard removes copies; teardown alone must preserve them. */
  async discardDrafts(keys: string[] = [...this.userDirty]): Promise<boolean> {
    const recoveries = keys.map((key) => this.tabs.get(key)).filter((tab): tab is TextTab => !!tab && isTextTab(tab));
    for (const tab of recoveries) tab.draftRecovery?.update(null);
    const cleared = (await Promise.all(recoveries.map((tab) => tab.draftRecovery?.flush() ?? true))).every(Boolean);
    if (!cleared) await this.reprotectDrafts();
    return cleared;
  }

  /** An aborted multi-buffer discard must not leave a stale saved indicator. */
  async reprotectDrafts(): Promise<boolean> {
    for (const key of this.userDirty) {
      const tab = this.tabs.get(key);
      if (tab && isTextTab(tab)) this.syncDirty(tab);
    }
    return this.flushDrafts();
  }

  /** True when at least one file or snapshot tab is open. */
  hasOpenTabs(): boolean {
    return this.order.length > 0;
  }

  /** Promote the preview tab to a permanent tab. */
  private pinPreview(): void {
    if (!this.previewKey) return;
    const tab = this.tabs.get(this.previewKey);
    if (tab) tab.dom.classList.remove("preview");
    this.previewKey = null;
  }

  /** The tab key for a pushed path. Paths are canonicalized once so macOS
   *  aliases (`/tmp` → `/private/tmp`) match the keys main already sends. */
  private resolveKey(path: string): string | null {
    const key = canonicalizePath(path);
    return this.tabs.has(key) ? key : null;
  }

  /** Update model content from the watcher (live edits). A model with
   *  unsaved user edits is never replaced silently: the tab shows a conflict
   *  and the user decides (save overwrites the disk, or revert the model). */
  updateContent(path: string, content: string, changedLines?: number[]): void {
    const resolved = this.resolveKey(path);
    if (resolved === null) return;
    const tab = this.tabs.get(resolved)!;
    if (this.deletedOnDisk.delete(resolved)) {
      // A content push proves the file exists again. The deletion is gone
      // even though unsaved edits colliding with this push stay a conflict.
      tab.dom.classList.remove("deleted");
      tab.dom.title = tab.dom.classList.contains("conflict")
        ? `${resolved} — changed on disk while you have unsaved edits`
        : "";
    }
    if (this.userDirty.has(resolved)) {
      if (!tab.dom.classList.contains("conflict")) {
        tab.dom.classList.add("conflict");
        tab.dom.title = `${resolved} — changed on disk while you have unsaved edits`;
        this.onConflict(resolved);
      }
      return;
    }
    if (!isTextTab(tab)) return;
    const model = tab.model;
    const before = model.getValue();
    if (before === content) return;
    // setValue fires with isFlush=true; the model's change handler uses that
    // to tell programmatic pushes from user edits.
    model.setValue(content);
    // The agent saved to disk, so this content is the new baseline. The
    // dot stays hidden: it marks unsaved user edits, not agent writes.
    // Without the reset, the next syncDirty compares against the
    // pre-push version and shows a phantom diff.
    tab.savedVersionId = model.getAlternativeVersionId();
    // Main diffs the watcher's pre-change cache. It is authoritative even
    // when this model missed an earlier push (large-file fetches).
    const changed = changedLines ?? changedLinesInAfter(before, content);
    this.paintAgentChanges(tab, changed);
    const first = changed[0];
    if (first === undefined) return;
    if (this.editor.getModel() === model) {
      this.revealAgentChange(first);
      tab.agentRevealLine = null;
    } else {
      tab.agentRevealLine = first;
    }
  }

  private paintAgentChanges(tab: TextTab, lines: number[]): void {
    const last = tab.model.getLineCount();
    const decos: monaco.editor.IModelDeltaDecoration[] = [];
    for (const line of lines) {
      if (line < 1 || line > last) continue;
      decos.push({ range: new monaco.Range(line, 1, line, 1), options: AGENT_CHANGE_DECO });
    }
    tab.changeDecorations = tab.model.deltaDecorations(tab.changeDecorations, decos);
  }

  private clearAgentChanges(key: string): void {
    const tab = this.tabs.get(key);
    if (!tab || !isTextTab(tab)) return;
    tab.agentRevealLine = null;
    if (tab.changeDecorations.length === 0) return;
    tab.changeDecorations = tab.model.deltaDecorations(tab.changeDecorations, []);
  }

  private revealAgentChange(line: number): void {
    this.editor.revealLineInCenter(line);
  }

  /** The tab dot reflects unsaved user edits only: content that matches
   *  the disk (agent pushes, saves, undo back to the saved version) hides
   *  it again. */
  private syncDirty(tab: TextTab): void {
    const dirty = tab.model.getAlternativeVersionId() !== tab.savedVersionId;
    tab.dirtyDot.style.display = dirty ? "inline-block" : "none";
    if (dirty) this.userDirty.add(tab.key);
    else this.userDirty.delete(tab.key);
    tab.draftRecovery?.update(dirty ? () => tab.model.getValue() : null);
  }

  /** Paths marked as the user's own (agent off-limits). */
  private mineKeys = new Set<string>();
  /** Fired when the user clicks the mine toggle on a tab. */
  onToggleMine: (path: string, owner: ProjectWorkspaceRef) => void = () => {};

  /** True when the path is marked as the user's own. */
  isMine(path: string): boolean {
    return this.mineKeys.has(path);
  }

  /** Mark a path (or clear the mark); updates the open tab. */
  setMine(path: string, mine: boolean): void {
    if (mine) this.mineKeys.add(path);
    else this.mineKeys.delete(path);
    const tab = this.tabs.get(path);
    if (tab) tab.dom.classList.toggle("mine", mine);
  }

  /** Re-apply the worldline badges on every open tab (worldline pushes). */
  refreshBadges(): void {
    for (const [key, tab] of this.tabs) {
      const badge = tab.dom.querySelector(".tab-worldline") as HTMLElement;
      if (!badge) continue;
      const label = this.tabBadge(key);
      badge.textContent = label ?? "";
      badge.style.display = label ? "" : "none";
      badge.title = label ? `worldline candidate ${label}` : "";
      badge.classList.toggle("a", label === "A");
      badge.classList.toggle("b", label === "B");
    }
  }

  /** Reset tabs and editor state when the project changes. */
  resetForProject(): void {
    for (const key of [...this.order]) this.closeTab(key);
    this.previewKey = null;
    this.lastTimelineKey = null;
    this.clearMine();
    this.setProjectOpen(true, this.needsLogin);
  }

  /** Forget every mine mark (folder switch resets ownership). */
  clearMine(): void {
    this.mineKeys.clear();
    for (const tab of this.tabs.values()) tab.dom.classList.remove("mine");
  }

  private makeTab(
    key: string,
    owner: ProjectWorkspaceRef | null,
    source: { model: monaco.editor.ITextModel; releaseModel: () => void; readOnly: boolean } | { media: MediaTab["media"] },
  ): OpenTab {
    const dom = document.createElement("div");
    dom.className = "editor-tab";
    const name = document.createElement("span");
    name.className = "tab-name";
    name.textContent = pathBasename(key);
    name.title = key;
    const dirty = document.createElement("span");
    dirty.className = "tab-dirty";
    dirty.style.display = "none";
    const mine = document.createElement("span");
    mine.className = "tab-mine";
    mine.textContent = "M";
    mine.title = "Mark as yours — the agent must not modify it";
    const wline = document.createElement("span");
    wline.className = "tab-worldline";
    wline.style.display = "none";
    const close = document.createElement("span");
    close.className = "tab-close";
    close.textContent = "×";
    const tab: OpenTab = "model" in source
      ? {
          key,
          media: null,
          readOnly: source.readOnly,
          model: source.model,
          owner,
          releaseModel: source.releaseModel,
          contentListener: null,
          dom,
          dirtyDot: dirty,
          savedVersionId: source.model.getAlternativeVersionId(),
          draftRecovery: null,
          recoveryDiskError: null,
          recoverySaveBlocked: false,
          changeDecorations: [],
          agentRevealLine: null,
        }
      : {
          key,
          media: source.media,
          owner,
          dom,
          dirtyDot: dirty,
        };
    // Listeners read tab.key so a post-open retarget keeps chrome working.
    mine.addEventListener("click", (e) => {
      e.stopPropagation();
      if (owner) this.onToggleMine(tab.key, owner);
    });
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.requestCloseTab(tab.key);
    });
    dom.append(dirty, name, mine, wline, close);
    if (this.mineKeys.has(key)) dom.classList.add("mine");
    dom.addEventListener("click", () => {
      // A direct editor gesture: this is the one activation path that
      // takes focus. Programmatic opens never steal terminal focus.
      this.activate(tab.key);
      if (isTextTab(tab)) this.focusEditor();
    });
    dom.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openTabMenu(tab.key, e.clientX, e.clientY);
    });
    // Middle-click closes, like VS Code.
    dom.addEventListener("mousedown", (e) => {
      if (e.button === 1) {
        e.preventDefault();
        void this.requestCloseTab(tab.key);
      }
    });
    // Drag to reorder. The drop indicator is a class on the target tab;
    // the order itself commits on drop so a cancelled drag changes nothing.
    dom.draggable = true;
    dom.addEventListener("dragstart", (e) => {
      this.dragKey = tab.key;
      if (e.dataTransfer) {
        e.dataTransfer.setData("text/plain", tab.key);
        e.dataTransfer.effectAllowed = "move";
      }
      dom.classList.add("dragging");
    });
    dom.addEventListener("dragover", (e) => {
      if (!this.dragKey || this.dragKey === tab.key) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      const rect = dom.getBoundingClientRect();
      this.setDropTarget(tab.key, e.clientX > rect.left + rect.width / 2);
    });
    dom.addEventListener("drop", (e) => {
      e.preventDefault();
      this.commitDrop(tab.key);
    });
    dom.addEventListener("dragleave", () => this.clearDropTarget());
    dom.addEventListener("dragend", () => this.clearDrag());
    return tab;
  }

  private renderTabs(): void {
    this.tabsEl.replaceChildren();
    for (const key of this.order) {
      const tab = this.tabs.get(key);
      if (tab) this.tabsEl.appendChild(tab.dom);
    }
  }

  activate(key: string): void {
    const tab = this.tabs.get(key);
    if (!tab) return;
    this.activeKey = key;
    if (isTextTab(tab)) this.editor.setModel(tab.model);
    else this.editor.setModel(null);
    for (const t of this.tabs.values()) t.dom.classList.toggle("active", t.key === key);
    this.showTabContent(tab);
    this.syncEmptyState();
    this.layout();
    // No focus here: opening or switching tabs must not steal terminal
    // focus. Only a direct click on the tab chrome focuses (see makeTab).
    if (isTextTab(tab) && tab.agentRevealLine !== null) {
      this.revealAgentChange(tab.agentRevealLine);
      tab.agentRevealLine = null;
    }
  }

  /** Recalculate Monaco size. Call this after a hidden container becomes visible. */
  layout(): void {
    this.editor.layout();
  }

  private clearMedia(): void {
    this.imagePreview?.dispose();
    this.imagePreview = null;
    this.previewEl.replaceChildren();
  }

  private showTabContent(tab: OpenTab): void {
    this.clearMedia();
    if (isWebPreviewTab(tab)) {
      this.editorContainer.hidden = true;
      this.previewEl.hidden = true;
      this.webPreviewEl.hidden = false;
      const state = this.webPreviewStates.get(tab.webPreview.previewId);
      if (state) this.webPreviewPane.showPreview(state);
      const picked = this.webPreviewPicked.get(tab.webPreview.previewId);
      if (picked) this.webPreviewPane.showPicked(picked);
      return;
    }
    // A native preview composites above the DOM: switching to any other tab
    // hides it without closing the page (the tab keeps running).
    this.webPreviewEl.hidden = true;
    this.webPreviewPane.hideView();
    if (!tab.media) {
      this.previewEl.hidden = true;
      this.editorContainer.hidden = false;
      return;
    }
    this.editorContainer.hidden = true;
    this.previewEl.hidden = false;
    const src = previewMediaUrl(tab.key, tab.media.version);
    if (tab.media.kind === "image") {
      tab.imageState ??= { scale: null, left: 0, top: 0 };
      this.imagePreview = new ImagePreview(src, pathBasename(tab.key), tab.imageState);
      this.previewEl.append(this.imagePreview.element);
      return;
    }
    const frame = document.createElement("iframe");
    frame.title = pathBasename(tab.key);
    frame.src = src;
    this.previewEl.append(frame);
  }

  /** A watched image or PDF was rewritten. Reload the preview, not the text model. */
  refreshPreview(path: string, kind: PreviewKind, version: number): void {
    const resolved = this.resolveKey(path);
    if (resolved === null) return;
    const tab = this.tabs.get(resolved);
    if (!tab || !isMediaTab(tab)) return;
    tab.media = { kind, version };
    if (this.activeKey === resolved) {
      const focusedControl = this.imagePreview?.focusedControl ?? -1;
      this.showTabContent(tab);
      if (focusedControl >= 0) this.imagePreview?.restoreFocus(focusedControl);
    }
  }

  // ------------------------------------------------------- web preview tabs --

  /** Open or focus one live preview tab. Later state pushes update it in place. */
  openWebPreview(state: WebPreviewState): void {
    if (this.disposed) return;
    this.webPreviewStates.set(state.previewId, state);
    const key = `preview:${state.previewId}`;
    const existing = this.tabs.get(key);
    if (existing && isWebPreviewTab(existing)) {
      existing.webPreview = { previewId: state.previewId, url: state.url, title: state.title };
      this.updateWebPreviewTabChrome(existing);
      this.activate(key);
      return;
    }
    const dom = document.createElement("div");
    dom.className = "editor-tab web-preview-tab";
    const name = document.createElement("span");
    name.className = "tab-name";
    const dirty = document.createElement("span");
    dirty.className = "tab-dirty";
    dirty.style.display = "none";
    const close = document.createElement("span");
    close.className = "tab-close";
    close.textContent = "×";
    dom.append(dirty, name, close);
    const tab: WebPreviewTab = {
      key,
      media: null,
      webPreview: { previewId: state.previewId, url: state.url, title: state.title },
      owner: null,
      dom,
      dirtyDot: dirty,
    };
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      void this.requestCloseTab(key);
    });
    dom.addEventListener("click", () => this.activate(key));
    dom.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.openTabMenu(key, event.clientX, event.clientY);
    });
    dom.addEventListener("mousedown", (event) => {
      if (event.button === 1) {
        event.preventDefault();
        void this.requestCloseTab(key);
      }
    });
    this.updateWebPreviewTabChrome(tab);
    this.tabs.set(key, tab);
    this.order.push(key);
    this.renderTabs();
    this.syncEmptyState();
    this.activate(key);
    this.onFileOpened();
  }

  /** Apply one main-owned preview state push to its tab. */
  updateWebPreviewState(state: WebPreviewState): void {
    this.webPreviewStates.set(state.previewId, state);
    const key = `preview:${state.previewId}`;
    const tab = this.tabs.get(key);
    if (!tab || !isWebPreviewTab(tab)) return;
    tab.webPreview = { previewId: state.previewId, url: state.url, title: state.title };
    this.updateWebPreviewTabChrome(tab);
    if (this.activeKey === key) this.webPreviewPane.updateState(state);
  }

  /** Show a staged inspector pick when its preview is the active tab. */
  showWebPreviewPicked(picked: WebPreviewPickedElement): void {
    this.webPreviewPicked.set(picked.previewId, picked);
    if (this.activeKey === `preview:${picked.previewId}`) this.webPreviewPane.showPicked(picked);
  }

  /** Hide the native view while an overlay covers it; never closes it. */
  setWebPreviewSuspended(suspended: boolean): void {
    this.webPreviewPane.setSuspended(suspended);
  }

  /** Re-measure the active preview after layout or project changes. */
  syncWebPreviewBounds(): void {
    this.webPreviewPane.syncBounds();
  }

  /** Report the native view invisible without touching its page. */
  hideWebPreviewView(): void {
    this.webPreviewPane.hideView();
  }

  private updateWebPreviewTabChrome(tab: WebPreviewTab): void {
    const state = this.webPreviewStates.get(tab.webPreview.previewId);
    const title = state?.title || tab.webPreview.title;
    const url = state?.url ?? tab.webPreview.url;
    const name = tab.dom.querySelector(".tab-name") as HTMLElement | null;
    if (name) {
      const label = title || webPreviewLabel(url);
      name.textContent = label.length > 42 ? `${label.slice(0, 41)}…` : label;
      name.title = url;
    }
    tab.dom.title = url;
  }

  /** Move cursor to line/column and scroll it into center. Never focuses:
   *  navigation from the terminal, search, or review must not steal focus. */
  revealPosition(line: number, column?: number): void {
    const col = typeof column === "number" && column > 0 ? column : 1;
    this.editor.setPosition({ lineNumber: line, column: col });
    this.editor.revealPositionInCenter({ lineNumber: line, column: col });
  }

  /** Focus the editor without scrolling the terminal pane. Direct
   *  gestures (tab click, modal file pick) take focus; programmatic
   *  opens never steal it. Goes through the editor API: with the
   *  EditContext renderer the first textarea in the DOM is the IME
   *  one, and focusing it leaves the editor without text focus, so
   *  typing and menu edit commands silently go nowhere. */
  focusEditor(): void {
    this.editor.focus();
  }

  /** User-initiated close: prompt when this tab has unsaved edits. */
  requestCloseTab(key: string): Promise<boolean> {
    return this.requestCloseKeys([key]);
  }

  private detachTab(key: string): void {
    const tab = this.tabs.get(key);
    if (!tab) return;
    if (isWebPreviewTab(tab)) {
      this.webPreviewStates.delete(tab.webPreview.previewId);
      this.webPreviewPicked.delete(tab.webPreview.previewId);
      if (this.activeKey === key) this.webPreviewPane.hideView();
      this.onCloseWebPreview(tab.webPreview.previewId);
    } else if (isTextTab(tab)) {
      if (tab.draftRecovery && tab.owner) {
        const token = tab.draftRecovery.token;
        const owner = tab.owner;
        void tab.draftRecovery.flush().then(() => window.termina.releaseEditorDraft(token, owner)).catch(() => undefined);
      }
      tab.contentListener?.dispose();
      tab.contentListener = null;
      tab.releaseModel();
    }
    this.tabs.delete(key);
    this.order = this.order.filter((k) => k !== key);
    this.userDirty.delete(key);
    this.deletedOnDisk.delete(key);
    if (this.previewKey === key) this.previewKey = null;
  }

  private finishTabRemoval(removedActive: boolean): void {
    this.renderTabs();
    if (removedActive) {
      this.activeKey = this.order.length ? this.order[this.order.length - 1] : null;
      if (this.activeKey) this.activate(this.activeKey);
      else {
        this.editor.setModel(null);
        this.previewEl.hidden = true;
        this.webPreviewEl.hidden = true;
        this.webPreviewPane.hideView();
        this.clearMedia();
        this.editorContainer.hidden = false;
        this.syncEmptyState();
      }
    }
    if (this.order.length === 0) this.onBecameEmpty();
  }

  closeTab(key: string): void {
    if (!this.tabs.has(key)) return;
    const removedActive = this.activeKey === key;
    this.detachTab(key);
    this.deletedOnDisk.delete(key);
    this.finishTabRemoval(removedActive);
  }

  private async confirmRecoveredSave(tab: TextTab, writerId?: string): Promise<boolean> {
    if (tab.recoverySaveBlocked) {
      toast(tab.recoveryDiskError ?? "copy the recovered text to another file before saving", "error");
      return false;
    }
    const deleted = this.deletedOnDisk.has(tab.key);
    if (!deleted && !tab.recoveryDiskError) return true;
    // Run-start flushes must not implicitly restore or replace a changed file.
    if (writerId) return false;
    const result = await showConfirm(deleted ? "Restore deleted file" : "Replace current file", deleted
      ? `Saving recreates ${pathBasename(tab.key)} with this buffer's text. The recovery copy stays intact if you cancel.`
      : `The current file cannot be opened as editable text (${tab.recoveryDiskError}). Saving replaces it with this recovered buffer. Cancel to keep both unchanged.`);
    return result.confirmed === true;
  }

  async saveActive(): Promise<void> {
    if (!this.activeKey || this.activeKey.startsWith("timeline:")) return;
    const tab = this.tabs.get(this.activeKey);
    if (!tab || !isTextTab(tab) || tab.readOnly) return;
    if (!tab.owner) {
      toast(`could not save ${pathBasename(tab.key)}: file owner is unavailable`, "error");
      return;
    }
    await this.chainSave(tab.key, async () => {
      const live = this.tabs.get(tab.key);
      // The tab closed (or was replaced) while queued: a stale op must not
      // touch the disposed model, let alone a new tab under the same key.
      if (!live || live !== tab || !live.owner || !isTextTab(live)) return;
      if (!(await this.confirmRecoveredSave(live))) return;
      if (this.tabs.get(tab.key) !== live) return;
      const submittedText = live.model.getValue();
      const submittedVersion = live.model.getAlternativeVersionId();
      const savedAtSubmit = live.savedVersionId;
      const restore = this.deletedOnDisk.has(live.key);
      let res: { ok: boolean; error?: string };
      try {
        res = await window.termina.saveFile(live.key, submittedText, live.owner, restore);
      } catch (err) {
        toast(`could not save ${pathBasename(live.key)}: ${(err as Error).message}`, "error");
        return;
      }
      if (res.ok) {
        this.acknowledgeSave(live.key, live.model, submittedVersion, savedAtSubmit);
      } else if (this.deletedOnDisk.has(live.key)) {
        toast(`could not restore ${pathBasename(live.key)} (deleted on disk): ${res.error ?? "unknown error"}`, "error");
      } else {
        toast(`could not save ${pathBasename(live.key)}: ${res.error ?? "unknown error"}`, "error");
      }
    });
  }

  /** In-flight save per tab key. Overlapping saves for one tab chain instead
   *  of racing: each op submits the latest model text, the last writer wins
   *  on disk, and acknowledgments apply in completion order. */
  private saveQueue = new Map<string, Promise<unknown>>();

  private chainSave<T>(key: string, op: () => Promise<T>): Promise<T> {
    const prev = this.saveQueue.get(key) ?? Promise.resolve();
    const next = prev.then(op, op);
    this.saveQueue.set(key, next);
    const cleanup = (): void => {
      if (this.saveQueue.get(key) === next) this.saveQueue.delete(key);
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  /** Shared save acknowledgment for ordinary save and flush-save. Only the
   *  submitted version is persisted, so the baseline advances to exactly
   *  that — never to the model's newer current version. The baseline moves
   *  only when nothing else claimed it while the save was pending (a watcher
   *  push under a clean buffer, or an already-applied newer ack); dirty
   *  state always recomputes from the current model. A closed or replaced
   *  tab ignores the late ack. */
  private acknowledgeSave(key: string, model: monaco.editor.ITextModel, submittedVersion: number, savedAtSubmit: number): void {
    const tab = this.tabs.get(key);
    if (!tab || !isTextTab(tab) || tab.model !== model) return;
    tab.recoveryDiskError = null;
    tab.recoverySaveBlocked = false;
    if (tab.savedVersionId === savedAtSubmit) tab.savedVersionId = submittedVersion;
    this.syncDirty(tab);
    if (this.deletedOnDisk.delete(key)) {
      // The save recreated the file: disk now holds the submitted text, so
      // the deletion conflict is resolved (remaining dirt is ordinary typing).
      tab.dom.classList.remove("deleted", "conflict");
      tab.dom.title = "";
    } else if (!this.userDirty.has(key)) {
      tab.dom.classList.remove("conflict");
      tab.dom.title = "";
    }
  }

  /** Save every model with unsaved user edits. Returns the failed paths.
   *  With `writerId` (the write-lease holder) the saves bypass the lease
   *  block — the flush IS the holder's operation. */
  async flushAll(writerId?: string): Promise<{ ok: boolean; failed: string[] }> {
    return this.flushKeys([...this.userDirty], writerId);
  }

  /** Save the given dirty keys through the same file:save / flush-save path. */
  async flushKeys(keys: string[], writerId?: string): Promise<{ ok: boolean; failed: string[] }> {
    const failed: string[] = [];
    for (const key of keys) {
      if (!this.userDirty.has(key)) continue;
      const tab = this.tabs.get(key);
      if (!tab || !isTextTab(tab)) continue;
      if (!tab.owner || tab.readOnly) {
        failed.push(key);
        continue;
      }
      const ok = await this.chainSave(key, async () => {
        const live = this.tabs.get(key);
        if (!live || live !== tab || !live.owner || !isTextTab(live)) return false;
        if (!(await this.confirmRecoveredSave(live, writerId))) return false;
        if (this.tabs.get(key) !== live) return false;
        const submittedText = live.model.getValue();
        const submittedVersion = live.model.getAlternativeVersionId();
        const savedAtSubmit = live.savedVersionId;
        const restore = this.deletedOnDisk.has(live.key);
        let res: { ok: boolean; error?: string };
        try {
          res = writerId
            ? await window.termina.flushSave(live.key, submittedText, writerId, live.owner, restore)
            : await window.termina.saveFile(live.key, submittedText, live.owner, restore);
        } catch {
          return false;
        }
        if (res.ok) this.acknowledgeSave(live.key, live.model, submittedVersion, savedAtSubmit);
        return res.ok;
      });
      if (!ok) failed.push(key);
    }
    return { ok: failed.length === 0, failed };
  }

  /** True when any model has unsaved user edits. */
  hasDirtyModels(): boolean {
    return this.userDirty.size > 0;
  }

  /** Main defers these explicit discards until every close gate succeeds. */
  dirtyDraftTokens(): string[] {
    return [...this.userDirty].flatMap((key) => {
      const tab = this.tabs.get(key);
      return tab && isTextTab(tab) && tab.draftRecovery ? [tab.draftRecovery.token] : [];
    });
  }

  /** How many models have unsaved user edits. */
  dirtyCount(): number {
    return this.userDirty.size;
  }

  /** The file was deleted on disk. Clean tabs close; a dirty buffer stays
   *  open with a deleted-on-disk conflict — disk deletion is never consent
   *  to discard memory-only edits. The user explicitly saves to restore the
   *  file or closes (the usual unsaved prompt) to discard. */
  closeIfOpen(path: string): void {
    const resolved = this.resolveKey(path);
    if (resolved === null) return;
    if (this.userDirty.has(resolved)) {
      const tab = this.tabs.get(resolved);
      if (tab && !this.deletedOnDisk.has(resolved)) {
        this.deletedOnDisk.add(resolved);
        tab.dom.classList.add("conflict", "deleted");
        tab.dom.title = `${resolved} — deleted on disk; save to restore the file or close to discard`;
        this.onConflict(resolved);
      }
      return;
    }
    this.closeTab(resolved);
  }

  // ---------------- tab actions (VS Code-style context menu) ---------------

  private dragKey: string | null = null;
  private dropTarget: { key: string; after: boolean } | null = null;

  closeOthers(key: string): void {
    void this.requestCloseKeys(this.order.filter((k) => k !== key)).then((ok) => {
      if (ok && this.tabs.has(key)) this.activate(key);
    });
  }

  closeToLeft(key: string): void {
    const at = this.order.indexOf(key);
    if (at === -1) return;
    void this.requestCloseKeys(this.order.slice(0, at));
  }

  closeToRight(key: string): void {
    const at = this.order.indexOf(key);
    if (at === -1) return;
    void this.requestCloseKeys(this.order.slice(at + 1));
  }

  closeAllTabs(): Promise<boolean> {
    return this.requestCloseKeys([...this.order]);
  }

  private closeConfirm: Promise<boolean> | null = null;

  /** Prompt once for dirty keys, then close. Internal callers still use closeTab. */
  private requestCloseKeys(keys: string[]): Promise<boolean> {
    if (this.closeConfirm) return this.closeConfirm.then(() => false);
    const promise = this.requestCloseKeysOnce(keys);
    this.closeConfirm = promise;
    void promise.finally(() => {
      if (this.closeConfirm === promise) this.closeConfirm = null;
    });
    return promise;
  }

  private async requestCloseKeysOnce(keys: string[]): Promise<boolean> {
    const unique = [...new Set(keys)].filter((k) => this.tabs.has(k));
    if (unique.length === 0) return true;
    const dirtyKeys = unique.filter((k) => this.userDirty.has(k));
    const choice = dirtyKeys.length > 0
      ? await showUnsavedConfirm(
        "Unsaved changes",
        unsavedCloseMessage(dirtyKeys.length, dirtyKeys.length === 1 ? pathBasename(dirtyKeys[0]) : undefined),
      )
      : null;
    const decision = decideUnsavedClose(dirtyKeys.length > 0, choice);
    if (decision === "abort") return false;
    if (decision === "save") {
      // Flush the closing set, not the prompt-time dirties: a key dirtied
      // while the prompt was open must still be saved. Clean keys are skipped.
      const result = await this.flushKeys(unique);
      if (!result.ok) {
        toast(`could not save: ${result.failed.map((p) => pathBasename(p)).join(", ")}`, "error");
        return false;
      }
    }
    const copiesUpdated = decision === "save" ? await this.flushDrafts() : await this.discardDrafts(unique);
    if (!copiesUpdated) {
      toast("could not update recovery copies; the tabs remain open", "error");
      return false;
    }
    if (decision === "save" && unique.some((key) => this.userDirty.has(key))) {
      toast("files changed while saving; review the latest edits before closing", "warning");
      return false;
    }
    this.closeKeys(unique);
    return true;
  }

  private closeKeys(keys: string[]): void {
    if (keys.length <= 1) {
      for (const k of keys) this.closeTab(k);
      return;
    }
    let removedActive = false;
    for (const k of keys) {
      if (!this.tabs.has(k)) continue;
      if (this.activeKey === k) removedActive = true;
      this.detachTab(k);
    }
    this.finishTabRemoval(removedActive);
  }

  private setDropTarget(key: string, after: boolean): void {
    const tab = this.tabs.get(key);
    if (!tab) return;
    if (this.dropTarget?.key === key && this.dropTarget.after === after) return;
    this.clearDropTarget();
    this.dropTarget = { key, after };
    tab.dom.classList.add(after ? "drop-after" : "drop-before");
  }

  private clearDropTarget(): void {
    if (!this.dropTarget) return;
    const el = this.tabs.get(this.dropTarget.key)?.dom;
    if (el) { el.classList.remove("drop-before", "drop-after"); }
    this.dropTarget = null;
  }

  private clearDrag(): void {
    this.dragKey = null;
    this.clearDropTarget();
    this.tabsEl.querySelectorAll(".dragging").forEach((el) => el.classList.remove("dragging"));
  }

  private commitDrop(targetKey: string): void {
    const dragKey = this.dragKey;
    const after = this.dropTarget?.key === targetKey ? this.dropTarget.after : false;
    this.clearDrag();
    if (!dragKey || dragKey === targetKey) return;
    const from = this.order.indexOf(dragKey);
    if (from === -1) return;
    this.order.splice(from, 1);
    const to = this.order.indexOf(targetKey) + (after ? 1 : 0);
    this.order.splice(to, 0, dragKey);
    this.renderTabs();
  }

  private openTabMenu(key: string, x: number, y: number): void {
    const tab = this.tabs.get(key);
    if (!tab) return;
    if (isWebPreviewTab(tab)) {
      // A preview is not a filesystem path: only lifecycle actions apply.
      showContextMenu(
        [
          { label: "Close", action: () => void this.requestCloseTab(key) },
          { label: "Close Others", action: () => this.closeOthers(key) },
        ],
        x,
        y,
      );
      return;
    }
    const idx = this.order.indexOf(key);
    const isTimeline = key.startsWith("timeline:");
    const relPath = isTimeline ? null : this.relativePath(key);
    showContextMenu(
      [
        { label: "Close", action: () => void this.requestCloseTab(key) },
        { label: "Close Others", action: () => this.closeOthers(key) },
        { label: "Close to the Left", disabled: idx === 0, action: () => this.closeToLeft(key) },
        { label: "Close to the Right", disabled: idx === this.order.length - 1, action: () => this.closeToRight(key) },
        { label: "Close All", action: () => this.closeAllTabs() },
        ...(this.previewKey === key ? [{ label: "Keep Open", action: () => this.pinPreview() }] : []),
        ...(isTimeline
          ? []
          : [
              { separator: true },
              { label: "Copy Path", action: () => copyText(key, "Path copied") },
              {
                label: "Copy Relative Path",
                disabled: relPath === null,
                action: () => {
                  if (relPath === null) return;
                  copyText(relPath, "Relative path copied");
                },
              },
            ]),
      ],
      x,
      y,
    );
  }

  private relativePath(absPath: string): string | null {
    const root = this.projectRootProvider()?.replace(/\/+$/, "");
    if (!root || !absPath.startsWith(`${root}/`)) return null;
    return absPath.slice(root.length + 1);
  }

  /**
   * Session Timeline: open a read-only tab showing a file snapshot taken at
   * a past moment (the content lives in the event, not on disk). The tab key
   * is namespaced so it never collides with the real file and watcher updates
   * never touch it.
   */
  private lastTimelineKey: string | null = null;

  openSnapshot(terminalId: string, eventKey: string, relPath: string, content: string, label: string, replay = false): void {
    const key = `timeline:${terminalId}:${eventKey}`;
    const prevKey = this.lastTimelineKey;
    // Replay shows one tab: close the previous snapshot tab. Clicks keep one
    // tab per dot, so comparing moments stays easy.
    const existing = this.tabs.get(key);
    if (existing && isTextTab(existing)) {
      existing.model.setValue(content);
      this.activate(key);
      this.onFileOpened();
      this.lastTimelineKey = key;
      if (replay && prevKey && prevKey !== key && this.tabs.has(prevKey)) this.closeTab(prevKey);
      return;
    }
    const MAX_OPEN_SNAPSHOT_TABS = 10;
    if (!replay) {
      const openSnapshots = this.order.filter((k) => k.startsWith("timeline:"));
      if (openSnapshots.length >= MAX_OPEN_SNAPSHOT_TABS) {
        const oldest = openSnapshots[0];
        if (oldest && oldest !== key && this.tabs.has(oldest)) this.closeTab(oldest);
      }
    }
    const replacingPreview = this.previewKey && this.previewKey !== key ? this.previewKey : null;
    const model = monaco.editor.createModel(content, languageForPath(relPath), monaco.Uri.parse(`timeline://${terminalId}/${encodeURIComponent(eventKey)}`));
    const tab = this.makeTab(key, null, { model, releaseModel: () => model.dispose(), readOnly: true });
    tab.dom.classList.add("timeline-tab");
    tab.dom.title = `${relPath} — ${label}`;
    this.tabs.set(key, tab);
    this.order.push(key);
    if (replay && prevKey && prevKey !== key && this.tabs.has(prevKey)) this.closeTab(prevKey);
    if (replacingPreview && this.tabs.has(replacingPreview)) this.closeTab(replacingPreview);
    this.renderTabs();
    this.syncEmptyState();
    this.activate(key);
    this.onFileOpened();
    this.lastTimelineKey = key;
    // The test suites read the snapshot from the model, not the DOM render.
    (window as unknown as Record<string, unknown>).__timelineTab = { key, content };
  }

  /** True when the active model is a timeline snapshot (read-only view). */
  isTimelineActive(): boolean {
    return this.activeKey !== null && this.activeKey.startsWith("timeline:");
  }

  /** True when the editor (not the terminal) owns keyboard focus. */
  hasTextFocus(): boolean {
    return this.editor.hasTextFocus();
  }

  /**
   * True when Edit/clipboard commands should hit this editor. Text focus is
   * the usual case. The EditContext IME textarea can hold DOM focus without
   * `hasTextFocus()`, and menu routing that required text focus then fell
   * through to a native clipboard command that no-ops. Find/replace inputs
   * keep their own clipboard.
   */
  private editorOwnsClipboard(): boolean {
    if (this.editor.hasTextFocus()) return true;
    const node = this.editor.getContainerDomNode();
    const el = document.activeElement;
    if (!node || !el || !node.contains(el)) return false;
    return !(el instanceof HTMLInputElement);
  }

  /**
   * Copy/cut/paste via the host clipboard. Monaco's clipboard actions call
   * `execCommand`, which does not reliably fire under EditContext in this
   * Electron renderer (`isNative` is false, so Monaco's Electron workaround
   * never runs). The menu still eats Cmd/Ctrl+X/C/V, so this is the one path.
   */
  private async runEditorClipboard(kind: "copy" | "cut" | "paste"): Promise<void> {
    const readOnly = this.editor.getOption(monaco.editor.EditorOption.readOnly);
    if (kind === "paste") {
      if (readOnly) return;
      let text: string;
      try {
        text = await window.termina.readClipboard();
      } catch {
        toast("could not access the clipboard", "warning");
        return;
      }
      this.editor.trigger("keyboard", "paste", { text });
      return;
    }
    const model = this.editor.getModel();
    const selection = this.editor.getSelection();
    if (!model || !selection) return;
    const text = selection.isEmpty()
      ? model.getLineContent(selection.startLineNumber) + model.getEOL()
      : model.getValueInRange(selection);
    try {
      const res = await window.termina.writeClipboard(text);
      if (!res.ok) {
        toast(res.error ?? "could not access the clipboard", "warning");
        return;
      }
    } catch {
      toast("could not access the clipboard", "warning");
      return;
    }
    if (kind === "cut" && !readOnly) this.editor.trigger("keyboard", "cut", null);
  }

  /**
   * Run a menu command on the editor. Return false when the editor is
   * not focused. The caller can then use the terminal or the browser.
   * Undo/redo use the core command ids: the `editor.action.undo` /
   * `editor.action.redo` aliases no longer exist in current Monaco, so
   * triggering them is a silent no-op.
   */
  runMenuEdit(kind: "undo" | "redo" | "select-all" | "find" | "copy" | "cut" | "paste"): boolean {
    if (kind === "copy" || kind === "cut" || kind === "paste") {
      if (!this.editorOwnsClipboard()) return false;
      void this.runEditorClipboard(kind);
      return true;
    }
    if (kind === "select-all") {
      if (!this.editorOwnsClipboard()) return false;
      this.editor.trigger("menu", "editor.action.selectAll", null);
      return true;
    }
    if (!this.editor.hasTextFocus()) return false;
    const actions = {
      undo: "undo",
      redo: "redo",
      find: "actions.find",
    } as const;
    this.editor.trigger("menu", actions[kind], null);
    return true;
  }

  dispose(): void {
    this.disposed = true;
    if (this.layoutRaf) cancelAnimationFrame(this.layoutRaf);
    this.layoutRaf = 0;
    this.layoutObserver?.disconnect();
    this.layoutObserver = null;
    closeContextMenu();
    this.clearMedia();
    this.webPreviewPane.dispose();
    this.previewEl.remove();
    this.webPreviewEl.remove();
    this.editor.dispose();
    for (const tab of this.tabs.values()) {
      if (!isTextTab(tab)) continue;
      tab.contentListener?.dispose();
      tab.contentListener = null;
      tab.releaseModel();
    }
    this.tabs.clear();
    this.order = [];
    this.userDirty.clear();
    this.deletedOnDisk.clear();
    this.mineKeys.clear();
  }
}
