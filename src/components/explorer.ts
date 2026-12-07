/**
 * File explorer: shows the project folder tree, opens files in the
 * project editor, and supports create / rename / delete of files and folders.
 * Directories load lazily on expand; the tree refreshes from watcher events.
 * Entries drag onto folders to move (cut + paste); the move itself reuses
 * the explorer:paste backend, so no new IPC exists for drag-drop.
 */
import { canonicalizePath } from "../../shared/canonical-path";
import { type CommandId, type ContentHit, type ExplorerEntry, type ProjectWorkspaceRef } from "../../shared/types";
import { isRecord } from "../../shared/guards";
import {
  ancestorDirs,
  canDropEntry,
  computeChangedSets,
  deleteConfirmMessage,
  isMarkedChanged,
  normalizeRelPath,
  parentRel,
  targetDirRel,
} from "../explorer-file";
import { showContextMenu, closeContextMenu, type ContextMenuItem } from "./context-menu";
import { copyText, showConfirm, showInput, toast } from "./modals";
import { ExplorerContent } from "./explorer-content";
import { ExplorerFilter } from "./explorer-filter";
import { ExplorerKeyboard } from "./explorer-keyboard";
import { ExplorerRefresh } from "./explorer-refresh";
import {
  applyRowA11y,
  makeChangeMark,
  makeFileIcon,
  makeNameEl,
  makeNote,
  type DirState,
  type DirView,
} from "./explorer-rows";

/** Shape guard for listDir entries. Main is same-app trusted, but a malformed
 *  entry must not throw inside renderChildren: it runs under floated
 *  `void refresh()` calls, where a throw is an unhandled rejection that
 *  silently kills the refresh. Malformed entries are skipped. */
function isExplorerEntry(value: unknown): value is ExplorerEntry {
  if (!isRecord(value)) return false;
  return typeof value.path === "string" && typeof value.relPath === "string" && typeof value.name === "string"
    && (value.type === "file" || value.type === "dir");
}





export class Explorer {
  private treeEl: HTMLElement;
  private dirs = new Map<string, DirState>(); // keyed by abs path
  /** Mounted directory nodes, so watcher refreshes can target one branch. */
  private dirViews = new Map<string, DirView>();
  private owner: Readonly<ProjectWorkspaceRef> | null = null;
  private readOnly = true;
  private projectCwd: string | null = null;
  private selected: ExplorerEntry | null = null;
  /** Project-relative entry waiting for Paste. */
  private clipboardEntry: { relPath: string; cut: boolean } | null = null;
  /** Entry being dragged; null outside a drag. Drop validity reads this. */
  private dragSrc: ExplorerEntry | null = null;
  /** Pending auto-expand of a collapsed folder hovered mid-drag. */
  private expandTimer: ReturnType<typeof setTimeout> | null = null;

  private onOpenFile: (absPath: string, preview?: boolean) => void = () => {};
  private onContentHit: (relPath: string, line: number, column: number) => void = () => {};
  /** Project-relative files the agent changed (row dot marker). */
  private changedRel = new Set<string>();
  /** Project-relative directories containing a changed file, so a collapsed
   *  branch still shows that something inside it changed. */
  private changedDirRel = new Set<string>();
  private filterInput: HTMLInputElement | null = null;
  private filterClearBtn: HTMLButtonElement | null = null;
  /** The entry behind each row, so keyboard actions act on the same object the
   *  mouse does. Keyed by element so a rebuilt row never inherits a stale one. */
  private readonly rowEntry = new WeakMap<HTMLElement, ExplorerEntry>();
  /** Mounted rows keyed by normalized relative path for O(1) lookup and filter/mark passes. */
  private readonly rowsByRel = new Map<string, HTMLElement>();
  /** Rows currently highlighted as drag-drop targets so clearing stays O(1). */
  private readonly dropTargetRows = new Set<HTMLElement>();
  /** The row currently painted as selected, so `select` clears exactly one. */
  private selectedRow: HTMLElement | null = null;
  private keyboard!: ExplorerKeyboard;
  private filter!: ExplorerFilter;
  private tree!: ExplorerRefresh;
  private content!: ExplorerContent;

  constructor(container: HTMLElement) {
    this.treeEl = container.querySelector("#explorer-tree") as HTMLElement;
    this.filterInput = container.querySelector<HTMLInputElement>("#explorer-filter-input");
    this.filterClearBtn = container.querySelector<HTMLButtonElement>("#explorer-filter-clear");
    this.filterInput?.addEventListener("input", () => {
      this.syncFilterClear();
      this.filter.setFilter(this.filterInput?.value ?? "");
    });
    // Keep focus in the box: mousedown on × would otherwise steal it.
    this.filterClearBtn?.addEventListener("mousedown", (e) => e.preventDefault());
    this.filterClearBtn?.addEventListener("click", () => this.clearFilter(true));
    this.filterInput?.addEventListener("keydown", (e) => {
      // Escape clears the filter and hands focus back to the tree, so the
      // arrow keys keep working without a mouse trip.
      if (e.key === "Escape" && this.filterInput?.value) {
        e.preventDefault();
        this.clearFilter(false);
        this.keyboard.restoreFocus();
        return;
      }
      // Down/Up leave the box for the tree, matching the filter-then-navigate flow.
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (e.key === "ArrowDown" && this.content.focusFirstHit()) {
          e.preventDefault();
          return;
        }
        const row = this.keyboard.currentRow(this.keyboard.visibleRows());
        if (!row) return;
        e.preventDefault();
        this.keyboard.focusRow(row);
      }
    });
    this.treeEl.addEventListener("contextmenu", (e) => {
      if ((e.target as HTMLElement).closest(".explorer-row")) return;
      e.preventDefault();
      if (!this.projectCwd) return;
      showContextMenu(this.rootMenuItems(), e.clientX, e.clientY);
    });
    this.keyboard = new ExplorerKeyboard({
      treeEl: this.treeEl,
      rowEntry: this.rowEntry,
      rowsByRel: this.rowsByRel,
      dirViews: this.dirViews,
      select: (entry, row) => this.select(entry, row),
      invalidateDisconnectedSelection: () => {
        if (this.selectedRow && !this.selectedRow.isConnected) {
          this.selected = null;
          this.selectedRow = null;
        }
      },
      setDirExpanded: (absPath, expanded) => this.setDirExpanded(absPath, expanded),
      deleteAt: (entry) => this.deleteAt(entry),
      renameAt: (entry) => this.renameAt(entry),
      openFile: (absPath, preview) => this.onOpenFile(absPath, preview),
    });
    this.filter = new ExplorerFilter({
      treeEl: this.treeEl,
      rowsByRel: this.rowsByRel,
      filterInput: this.filterInput,
      projectCwd: () => this.projectCwd,
      expandToMatches: (matches) => this.expandToMatches(matches),
      restoreFocus: () => this.keyboard.restoreFocus(),
    });
    this.tree = new ExplorerRefresh({
      treeEl: this.treeEl,
      rowsByRel: this.rowsByRel,
      projectCwd: () => this.projectCwd,
      dirs: this.dirs,
      dirViews: this.dirViews,
      renderChildren: (children, entry, state, force) => this.renderChildren(children, entry, state, force),
      makeDirRow: (entry, forceOpen) => this.makeDirRow(entry, forceOpen),
      applyFilter: () => this.filter.applyFilter(),
      restoreFocus: () => this.keyboard.restoreFocus(),
    });
    this.treeEl.addEventListener("keydown", (e) => this.keyboard.onKeyDown(e));
    // Focus can leave the tree (Tab away); keep the roving row in sync so
    // returning to the tree resumes where the user was.
    this.treeEl.addEventListener("focusout", () => this.keyboard.storeFocusedRow());
    this.content = new ExplorerContent(container, {
      onContentHit: (relPath, line, column) => this.onContentHit(relPath, line, column),
      focusFilter: () => this.filterInput?.focus(),
    });
    void this.tree.renderRoot();
  }

  // ------------------------------------------------- keyboard + focus --

  async reveal(relPath: string): Promise<void> {
    const rel = normalizeRelPath(relPath);
    if (!rel || !this.projectCwd) return;
    const owner = this.owner;
    await this.expandToMatches([rel]);
    if (this.owner !== owner) return;
    const row = this.keyboard.rowByRel(rel);
    if (!row) return;
    this.keyboard.markFocus(row);
    const entry = this.rowEntry.get(row);
    if (entry) this.select(entry, row);
    row.scrollIntoView({ block: "nearest" });
  }

  /** A file/dir changed on disk (watcher events) — refresh lazily. */
  handleDiskChange(path?: string): void {
    this.tree.handleDiskChange(path);
  }

  async refresh(changedPaths?: string[]): Promise<void> {
    await this.tree.refresh(changedPaths);
  }

  showContentResults(pattern: string, hits: ContentHit[], truncated: boolean, error?: string): void {
    this.content.showContentResults(pattern, hits, truncated, error);
  }

  /** Generation for an in-flight modal search. Clear invalidates older deliveries. */
  contentGeneration(): number {
    return this.content.contentGeneration();
  }

  clearContentResults(): void {
    this.content.clearContentResults();
  }

  bind(handlers: { onOpenFile: (absPath: string, preview?: boolean) => void; onContentHit: (relPath: string, line: number, column: number) => void }): void {
    this.onOpenFile = handlers.onOpenFile;
    this.onContentHit = handlers.onContentHit;
  }

  /** File-menu commands (File → New File / New Folder / Rename / Delete…). */
  handleCommand(command: CommandId): void {
    if (this.readOnly && command !== "refresh") return;
    switch (command) {
      case "new-file":
        void this.createAt(this.createTargetRel(), "file");
        break;
      case "new-folder":
        void this.createAt(this.createTargetRel(), "dir");
        break;
      case "rename":
        this.withSelected((entry) => void this.renameAt(entry));
        break;
      case "delete":
        this.withSelected((entry) => void this.deleteAt(entry));
        break;
      case "refresh":
        void this.refresh();
        break;
    }
  }

  /** Empty the filter box and drop the live query. × keeps focus; Escape does not. */
  private clearFilter(keepInputFocus: boolean): void {
    if (this.filterInput) this.filterInput.value = "";
    this.filter.setFilter("");
    this.syncFilterClear();
    if (keepInputFocus) this.filterInput?.focus();
  }

  /** × is only in the tab order while the box has text. */
  private syncFilterClear(): void {
    if (this.filterClearBtn) this.filterClearBtn.hidden = !this.filterInput?.value;
  }

  /**
   * Folder a File-menu create should land in: the selected folder, the parent of
   * the selected file, or the project root when nothing is selected. The context
   * menu offers the same targets, so both paths agree.
   */
  private createTargetRel(): string {
    return this.selected ? targetDirRel(this.selected) : "";
  }

  /** Called when the project folder changes. Null clears the tree. */
  setProject(projectId: string | null, cwd: string | null, workspaceId: string | null, readOnly: boolean): void {
    this.tree.reset();
    this.owner = projectId && workspaceId && cwd ? Object.freeze({ projectId, workspaceId }) : null;
    this.readOnly = readOnly;
    this.projectCwd = cwd;
    this.dirs.clear();
    this.dirViews.clear();
    this.rowsByRel?.clear();
    this.dropTargetRows?.clear();
    this.selected = null;
    this.selectedRow = null;
    // Clipboard entries are project-relative: they never survive a switch.
    this.clipboardEntry = null;
    this.dragSrc = null;
    // Change marks are project-relative too; main re-pushes them per project.
    this.changedRel = new Set<string>();
    this.changedDirRel = new Set<string>();
    // The filter is project-relative too; clear it rather than carry matches over.
    this.filter.reset();
    if (this.filterInput) this.filterInput.value = "";
    this.syncFilterClear();
    // Keyboard state is project-relative as well.
    this.keyboard.reset();
    this.clearExpandTimer();
    // Content results are project-relative as well.
    this.clearContentResults();
    closeContextMenu();
    void this.tree.renderRoot();
  }

  private async expandToMatches(matches: readonly string[]): Promise<void> {
    const owner = this.owner;
    for (const match of matches) {
      for (const dirRel of ancestorDirs(match)) {
        if (this.owner !== owner) return;
        const mounted = this.mountedDirView(dirRel);
        if (mounted && !mounted.view.state.expanded) await this.setDirExpanded(mounted.absPath, true);
      }
    }
  }

  /** The mounted view for a project-relative directory, if it has one. */
  private mountedDirView(dirRel: string): { absPath: string; view: DirView } | null {
    const row = this.rowsByRel.get(dirRel);
    const rowPath = row?.dataset.path;
    if (rowPath) {
      const absPath = canonicalizePath(rowPath);
      const view = this.dirViews.get(absPath);
      if (view) return { absPath, view };
    }
    for (const [absPath, view] of this.dirViews) {
      if (normalizeRelPath(view.entry.relPath) === dirRel) return { absPath, view };
    }
    return null;
  }

  /**
   * Replace the agent-changed set. Main owns the modified list and pushes it;
   * the explorer only marks rows, so the dot can never disagree with the
   * Modified panel. Paths are project-relative (as `ModifiedFile.relPath`).
   */
  setModifiedFiles(relPaths: readonly string[]): void {
    const { files, dirs } = computeChangedSets(relPaths);
    this.changedRel = files;
    this.changedDirRel = dirs;
    this.applyChangeMarks();
  }

  /** True when this entry (or, for a directory, something inside it) changed. */
  private isChanged(entry: ExplorerEntry): boolean {
    return isMarkedChanged(entry.type, entry.relPath, this.changedRel, this.changedDirRel);
  }

  /** Re-mark every mounted row; toggles a class so the dot's width is fixed. */
  private applyChangeMarks(): void {
    for (const [rel, el] of this.rowsByRel) {
      el.classList.toggle("changed", isMarkedChanged(el.dataset.type, rel, this.changedRel, this.changedDirRel));
    }
  }

  private registerRow(row: HTMLElement): void {
    const rel = row.dataset.relPath;
    if (rel !== undefined) this.rowsByRel.set(rel, row);
  }

  private unregisterNode(node: HTMLElement): void {
    if (node.classList?.contains("explorer-node")) {
      const row = node.firstElementChild as HTMLElement | null;
      const rel = row?.dataset.relPath;
      if (rel !== undefined && this.rowsByRel.get(rel) === row) this.rowsByRel.delete(rel);
      if (row) this.dropTargetRows.delete(row);
      const nested = row?.nextElementSibling as HTMLElement | null;
      if (nested) this.unregisterSubtree(nested);
      return;
    }
    const rel = node.dataset?.relPath;
    if (rel !== undefined && this.rowsByRel.get(rel) === node) this.rowsByRel.delete(rel);
    this.dropTargetRows.delete(node);
  }

  private unregisterSubtree(container: HTMLElement): void {
    for (const child of container.children) {
      this.unregisterNode(child as HTMLElement);
    }
  }

  private makeDirRow(entry: ExplorerEntry, forceOpen = false): HTMLElement {
    const state = this.tree.dirState(entry.path);
    if (forceOpen) {
      state.expanded = true;
    }

    // A node is a row, with the children indented below it.
    const node = document.createElement("div");
    node.className = "explorer-node";

    const row = document.createElement("div");
    row.className = "explorer-row dir";
    row.dataset.path = entry.path;
    row.dataset.relPath = normalizeRelPath(entry.relPath);
    row.dataset.type = entry.type;
    row.dataset.name = entry.name || entry.path;
    if (this.isChanged(entry)) row.classList.add("changed");
    applyRowA11y(row, entry, state.expanded);

    const arrow = document.createElement("span");
    arrow.className = "explorer-arrow";
    arrow.setAttribute("aria-hidden", "true");
    arrow.textContent = state.expanded ? "▾" : "▸";

    const icon = document.createElement("span");
    icon.className = "explorer-icon dir-icon";
    icon.setAttribute("aria-hidden", "true");

    const name = makeNameEl(entry.name || entry.path, false);

    row.append(arrow, icon, name, makeChangeMark());
    const owner = this.owner;
    row.addEventListener("click", () => {
      if (this.owner !== owner) return;
      this.select(entry, row);
      this.keyboard.markFocus(row);
      void this.setDirExpanded(canonicalizePath(entry.path), !state.expanded);
    });
    this.bindRowMenu(row, entry);
    this.setupDragSource(row, entry);

    const children = document.createElement("div");
    children.className = "explorer-children";
    children.setAttribute("role", "group");
    node.append(row, children);
    node.dataset.path = entry.path;
    node.dataset.type = entry.type;
    this.rowEntry.set(row, entry);
    this.registerRow(row);
    this.dirViews.set(canonicalizePath(entry.path), { entry, state, node, children, row, arrow });
    // A refresh can rebuild this row; selection is owned here, not by the DOM.
    if (this.selected && canonicalizePath(this.selected.path) === canonicalizePath(entry.path)) this.select(entry, row);
    this.setupDirDrop(row, children, entry, state);
    return node;
  }

  /**
   * Expand or collapse a directory by its absolute path. One owner for the
   * toggle so the mouse, the keyboard and drop-to-expand cannot drift: it keeps
   * `state`, the chevron and `aria-expanded` in step, and drops the expansion
   * state of unmounted descendants when collapsing.
   */
  private async setDirExpanded(absPath: string, expanded: boolean): Promise<void> {
    const view = this.dirViews.get(canonicalizePath(absPath));
    if (!view || view.state.expanded === expanded) return;
    view.state.expanded = expanded;
    if (!expanded) {
      view.state.loadSeq += 1;
      view.state.loaded = false;
      this.tree.forgetMountedDescendants(view.children);
    }
    view.arrow.textContent = expanded ? "▾" : "▸";
    applyRowA11y(view.row, view.entry, expanded);
    const owner = this.owner;
    await this.renderChildren(view.children, view.entry, view.state);
    if (this.owner !== owner) return;
    // Collapsing may unmount the focused row; fall back to the folder itself.
    this.keyboard.restoreFocus(normalizeRelPath(view.entry.relPath));
  }

  private async renderChildren(children: HTMLElement, entry: ExplorerEntry, state: DirState, force = false): Promise<void> {
    if (!state.expanded) {
      this.unregisterSubtree(children);
      children.replaceChildren();
      return;
    }
    if (state.loaded && !force) return;
    const seq = ++state.loadSeq;
    const hadContent = state.loaded;
    if (!hadContent) {
      this.unregisterSubtree(children);
      children.replaceChildren();
      children.appendChild(makeNote("loading…"));
    }
    const owner = this.owner;
    const cwd = this.projectCwd;
    if (!owner) return;
    let res: { entries: ExplorerEntry[]; error?: string; truncated?: boolean };
    try {
      res = await window.termina.listDir(owner, entry.path);
    } catch (err) {
      if (!state.expanded || seq !== state.loadSeq || this.owner !== owner || this.projectCwd !== cwd) return;
      state.loaded = false;
      if (!hadContent) {
        this.unregisterSubtree(children);
        children.replaceChildren();
      }
      toast(`could not list ${entry.name}: ${(err as Error).message}`, "error");
      return;
    }
    if (!state.expanded || seq !== state.loadSeq || this.owner !== owner || this.projectCwd !== cwd) return;
    state.loaded = true;
    if (res.error) {
      state.loaded = false;
      if (!hadContent) {
        this.unregisterSubtree(children);
        children.replaceChildren();
      }
      toast(res.error, "error");
      return;
    }
    const entries = Array.isArray(res.entries) ? res.entries.filter(isExplorerEntry) : null;
    if (!entries) {
      state.loaded = false;
      if (!hadContent) {
        this.unregisterSubtree(children);
        children.replaceChildren();
      }
      toast(`could not list ${entry.name}: unexpected response`, "error");
      return;
    }
    const current = new Map<string, HTMLElement>();
    for (const child of children.children) {
      const node = child as HTMLElement;
      const path = node.dataset.path;
      if (path) current.set(canonicalizePath(path), node);
    }
    const nextDirPaths = new Set(entries.filter((child) => child.type === "dir").map((child) => canonicalizePath(child.path)));
    for (const [path, node] of current) {
      if (node.dataset.type === "dir" && !nextDirPaths.has(path)) this.tree.forgetDirectory(path);
    }
    const next: HTMLElement[] = [];
    const reused = new Set<HTMLElement>();
    if (res.truncated) {
      next.push(makeNote("folder truncated (too many entries)"));
    }
    for (const child of entries) {
      const existing = current.get(canonicalizePath(child.path));
      const canReuse = existing && existing.dataset.type === child.type;
      if (canReuse) reused.add(existing);
      const node = canReuse
        ? existing
        : child.type === "dir" ? this.makeDirRow(child) : this.makeFileRow(child);
      if (child.type === "dir") {
        const view = this.dirViews.get(canonicalizePath(child.path));
        if (view) view.entry = child;
      }
      node.dataset.path = child.path;
      node.dataset.type = child.type;
      next.push(node);
    }
    for (const node of current.values()) {
      if (!reused.has(node)) this.unregisterNode(node);
    }
    children.replaceChildren(...next);
    // Rows were rebuilt: apply the filter first so focus lands on a row that
    // survived it, not on one this refresh hid.
    this.filter.applyFilter();
    this.keyboard.restoreFocus();
  }

  private makeFileRow(entry: ExplorerEntry): HTMLElement {
    const row = document.createElement("div");
    row.className = "explorer-row file";
    row.dataset.path = entry.path;
    row.dataset.relPath = normalizeRelPath(entry.relPath);
    row.dataset.type = entry.type;
    row.dataset.name = entry.name;
    if (this.isChanged(entry)) row.classList.add("changed");
    applyRowA11y(row, entry);
    const icon = makeFileIcon(entry.name);
    icon.setAttribute("aria-hidden", "true");
    const name = makeNameEl(entry.name);
    row.append(icon, name, makeChangeMark());
    this.rowEntry.set(row, entry);
    this.registerRow(row);
    if (this.selected && canonicalizePath(this.selected.path) === canonicalizePath(entry.path)) this.select(entry, row);
    const owner = this.owner;
    row.addEventListener("click", () => {
      if (this.owner !== owner) return;
      this.select(entry, row);
      this.keyboard.markFocus(row);
      this.onOpenFile(entry.path, true);
    });
    row.addEventListener("dblclick", () => {
      if (this.owner !== owner) return;
      this.select(entry, row);
      this.keyboard.markFocus(row);
      this.onOpenFile(entry.path, false);
    });
    this.bindRowMenu(row, entry);
    this.setupDragSource(row, entry);
    // Dropping onto a file moves alongside it (into its parent folder).
    this.setupFileDrop(row, entry);
    return row;
  }

  private bindRowMenu(row: HTMLElement, entry: ExplorerEntry): void {
    const owner = this.owner;
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (this.owner !== owner) return;
      e.stopPropagation();
      this.select(entry, row);
      showContextMenu(this.entryMenuItems(entry), e.clientX, e.clientY);
    });
  }

  // ------------------------------------------------------------ drag-drop --

  /** The root never moves; every other row is a drag source. */
  private setupDragSource(row: HTMLElement, entry: ExplorerEntry): void {
    if (!entry.relPath || this.readOnly) return;
    const owner = this.owner;
    row.draggable = true;
    row.addEventListener("dragstart", (e) => {
      if (this.owner !== owner || this.readOnly) { e.preventDefault(); return; }
      closeContextMenu();
      this.dragSrc = entry;
      try {
        e.dataTransfer?.setData("text/plain", entry.relPath);
      } catch {
        /* some browsers throw when no data; validity uses dragSrc */
      }
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      row.classList.add("dragging");
    });
    row.addEventListener("dragend", () => {
      this.dragSrc = null;
      row.classList.remove("dragging");
      this.clearDropHighlight();
    });
  }

  /** A folder row (plus its children block, so empty folders accept drops). */
  private setupDirDrop(
    row: HTMLElement,
    children: HTMLElement,
    entry: ExplorerEntry,
    state: DirState,
  ): void {
    const owner = this.owner;
    const target = entry.relPath;
    const over = (e: DragEvent) => {
      if (this.owner !== owner || !this.canDrop(target)) return;
      // Invalid inner targets return early WITHOUT stopping propagation,
      // so an outer folder can still accept the drop. A valid inner target
      // claims the event so ancestors don't highlight alongside it.
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      this.setDropTarget(row, true);
      // Hovering a collapsed folder mid-drag expands it, like VS Code.
      if (!state.expanded && !this.expandTimer) {
        this.expandTimer = setTimeout(() => {
          this.expandTimer = null;
          if (this.owner !== owner || this.readOnly || !this.dragSrc || state.expanded) return;
          // Same toggle owner as click/keyboard: keeps the chevron and
          // aria-expanded in step with the state.
          void this.setDirExpanded(entry.path, true);
        }, 600);
      }
    };
    const leave = (e: DragEvent) => {
      // dragover/leaves fire between row and children; keep the highlight
      // while the pointer is still inside either one.
      const to = e.relatedTarget as Node | null;
      if (to && (row.contains(to) || children.contains(to))) return;
      this.setDropTarget(row, false);
      this.clearExpandTimer();
    };
    const drop = (e: DragEvent) => {
      if (this.owner !== owner || !this.canDrop(target)) return;
      e.preventDefault();
      e.stopPropagation();
      const src = this.dragSrc;
      this.dragSrc = null;
      this.setDropTarget(row, false);
      this.clearExpandTimer();
      // Pre-expand a collapsed target: the post-move refresh rebuilds the
      // tree (detaching these nodes), so expansion must live in dir state,
      // which survives refresh and renders the moved entry visible.
      if (src) {
        void this.setDirExpanded(entry.path, true);
        void this.moveDragged(src, target);
      }
    };
    row.addEventListener("dragover", over);
    row.addEventListener("dragenter", over);
    row.addEventListener("dragleave", leave);
    row.addEventListener("drop", drop);
    children.addEventListener("dragover", over);
    children.addEventListener("dragenter", over);
    children.addEventListener("dragleave", leave);
    children.addEventListener("drop", drop);
  }

  private setupFileDrop(row: HTMLElement, entry: ExplorerEntry): void {
    const owner = this.owner;
    const target = parentRel(entry.relPath);
    row.addEventListener("dragover", (e) => {
      if (this.owner !== owner || !this.canDrop(target)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      this.setDropTarget(row, true);
    });
    row.addEventListener("dragenter", (e) => {
      if (this.owner !== owner || !this.canDrop(target)) return;
      e.preventDefault();
      e.stopPropagation();
      this.setDropTarget(row, true);
    });
    row.addEventListener("dragleave", (e) => {
      const to = e.relatedTarget as Node | null;
      if (to && row.contains(to)) return;
      this.setDropTarget(row, false);
    });
    row.addEventListener("drop", (e) => {
      if (this.owner !== owner || !this.canDrop(target)) return;
      e.preventDefault();
      e.stopPropagation();
      const src = this.dragSrc;
      this.dragSrc = null;
      this.setDropTarget(row, false);
      if (src) void this.moveDragged(src, target);
    });
  }

  /** False for no-ops the backend would turn into " copy" duplicates. */
  private canDrop(targetDirRel: string): boolean {
    return !this.readOnly && canDropEntry(this.dragSrc, targetDirRel);
  }

  private clearExpandTimer(): void {
    if (this.expandTimer) {
      clearTimeout(this.expandTimer);
      this.expandTimer = null;
    }
  }

  private setDropTarget(row: HTMLElement, active: boolean): void {
    row.classList.toggle("drop-target", active);
    if (active) this.dropTargetRows.add(row);
    else this.dropTargetRows.delete(row);
  }

  private clearDropHighlight(): void {
    this.clearExpandTimer();
    for (const r of this.dropTargetRows) {
      r.classList.remove("drop-target");
    }
    this.dropTargetRows.clear();
  }

  /** Drag-drop is a cut + paste move; collisions keep the backend suffix. */
  private async moveDragged(src: ExplorerEntry, targetDirRel: string): Promise<boolean> {
    const owner = this.owner;
    if (!owner || this.readOnly) return false;
    try {
      const res = await window.termina.pasteEntry(owner, targetDirRel, src.relPath, true);
      if (this.owner !== owner) return false;
      if (!res.ok) {
        toast(res.error ?? "move failed", "error");
        return false;
      }
    } catch (err) {
      toast(`move failed: ${(err as Error).message}`, "error");
      return false;
    }
    await this.refresh();
    return true;
  }

  /** Highlight the selected row; keeps it as the rename/delete target. */
  private select(entry: ExplorerEntry, row: HTMLElement): void {
    this.selected = entry;
    const previous = this.selectedRow;
    if (previous && previous !== row) {
      previous.classList.remove("selected");
      previous.setAttribute("aria-selected", "false");
    }
    row.classList.add("selected");
    row.setAttribute("aria-selected", "true");
    this.selectedRow = row;
  }

  private withSelected(run: (entry: ExplorerEntry) => void): void {
    if (this.selected) run(this.selected);
    else toast("Select a file or folder in the explorer first", "warning");
  }

  private fenceMenu(items: ContextMenuItem[]): ContextMenuItem[] {
    const owner = this.owner;
    const mutations = new Set(["New File", "New Folder", "Cut", "Copy", "Paste", "Rename", "Delete"]);
    return items.map((item) => {
      const action = item.action;
      if (!action) return item;
      const mutation = mutations.has(item.label ?? "");
      return { ...item, disabled: item.disabled || (mutation && this.readOnly), action: () => {
        if (this.owner === owner && (!mutation || !this.readOnly)) action();
      } };
    });
  }

  private rootMenuItems(): ContextMenuItem[] {
    return this.fenceMenu([
      { label: "New File", action: () => void this.createAt("", "file") },
      { label: "New Folder", action: () => void this.createAt("", "dir") },
      { separator: true },
      { label: "Paste", disabled: this.clipboardEntry === null, action: () => void this.pasteAt("") },
      { separator: true },
      { label: "Refresh", action: () => void this.refresh() },
      { label: "Copy Path", action: () => this.copyPath(this.projectCwd ?? "") },
    ]);
  }

  private entryMenuItems(entry: ExplorerEntry): ContextMenuItem[] {
    const pasteTarget = targetDirRel(entry);
    const items: ContextMenuItem[] = [];
    if (entry.type === "file") {
      items.push({ label: "Open", action: () => this.onOpenFile(entry.path, false) });
    } else {
      items.push(
        { label: "New File", action: () => void this.createAt(targetDirRel(entry), "file") },
        { label: "New Folder", action: () => void this.createAt(targetDirRel(entry), "dir") },
        { separator: true },
      );
    }
    items.push(
      { label: "Cut", action: () => this.cutEntry(entry) },
      { label: "Copy", action: () => this.copyEntry(entry) },
      { label: "Paste", disabled: this.clipboardEntry === null, action: () => void this.pasteAt(pasteTarget) },
    );
    if (entry.type === "file") items.push({ separator: true });
    items.push(
      { label: "Copy Path", action: () => this.copyPath(entry.path) },
      { label: "Copy Relative Path", action: () => this.copyPath(entry.relPath) },
      { separator: true },
      { label: "Rename", action: () => void this.renameAt(entry) },
      { label: "Delete", action: () => void this.deleteAt(entry) },
    );
    if (entry.type === "dir") items.push({ label: "Refresh", action: () => void this.refresh() });
    return this.fenceMenu(items);
  }

  // -------------------------------------------------------------- actions --

  private cutEntry(entry: ExplorerEntry): void {
    if (!this.owner || this.readOnly) return;
    this.clipboardEntry = { relPath: entry.relPath, cut: true };
    toast(`Cut ${entry.relPath || entry.name} — paste to move`, "info");
  }

  private copyEntry(entry: ExplorerEntry): void {
    if (!this.owner || this.readOnly) return;
    this.clipboardEntry = { relPath: entry.relPath, cut: false };
    toast(`Copied ${entry.relPath || entry.name} — paste to duplicate`, "info");
  }

  /** Paste the clipboard entry under targetDir ("" is the project root). */
  private async pasteAt(targetDirRel: string): Promise<void> {
    const clip = this.clipboardEntry;
    const owner = this.owner;
    if (!clip || !owner || this.readOnly) return;
    let pastedName: string | undefined;
    try {
      const res = await window.termina.pasteEntry(owner, targetDirRel, clip.relPath, clip.cut);
      if (this.owner !== owner) return;
      if (!res.ok) {
        toast(res.error ?? "paste failed", "error");
        return;
      }
      pastedName = res.name;
    } catch (err) {
      toast(`paste failed: ${(err as Error).message}`, "error");
      return;
    }
    if (clip.cut) this.clipboardEntry = null; // a move pastes exactly once
    toast(`Pasted as ${pastedName ?? "entry"}`, "info");
    await this.refresh();
  }

  private copyPath(path: string): void {
    copyText(path, "Path copied");
  }

  private toastIfFailed(res: { ok: boolean; error?: string }): void {
    if (!res.ok) toast(res.error ?? "failed", "error");
  }

  private async createAt(parentRel: string, kind: "file" | "dir"): Promise<void> {
    const owner = this.owner;
    if (!owner || this.readOnly) return;
    const name = await showInput(kind === "file" ? "New file" : "New folder", "name", "");
    if (this.owner !== owner || this.readOnly || name.cancelled || !name.value?.trim()) return;
    const rel = parentRel ? `${parentRel}/${name.value.trim()}` : name.value.trim();
    try {
      const result = await window.termina.createEntry(owner, rel, kind);
      if (this.owner !== owner) return;
      this.toastIfFailed(result);
    } catch (err) {
      toast(`could not create: ${(err as Error).message}`, "error");
      return;
    }
    // Expand the target folder BEFORE refreshing, so an entry created in a
    // collapsed folder is revealed by the reload instead of staying hidden.
    await this.revealDirRel(parentRel);
    if (this.owner !== owner) return;
    await this.refresh();
  }

  /**
   * Expand the folder at a project-relative path when it is already mounted.
   * A new EMPTY folder fires no watcher file event, so opening its target is
   * what makes the result visible.
   */
  private async revealDirRel(rel: string): Promise<void> {
    if (!rel) return;
    const mounted = this.mountedDirView(rel);
    if (mounted) await this.setDirExpanded(mounted.absPath, true);
  }

  private async renameAt(entry: ExplorerEntry): Promise<void> {
    const owner = this.owner;
    if (!owner || this.readOnly) return;
    const res = await showInput("Rename", "new name", entry.name);
    if (this.owner !== owner || this.readOnly || res.cancelled || !res.value?.trim() || res.value.trim() === entry.name) return;
    try {
      const result = await window.termina.renameEntry(owner, entry.relPath, res.value.trim());
      if (this.owner !== owner) return;
      this.toastIfFailed(result);
    } catch (err) {
      toast(`could not rename: ${(err as Error).message}`, "error");
      return;
    }
    // Renames produce watcher delete+create events; refresh covers it.
    await this.refresh();
  }

  private async deleteAt(entry: ExplorerEntry): Promise<void> {
    const owner = this.owner;
    if (!owner || this.readOnly) return;
    const ok = await showConfirm("Delete", deleteConfirmMessage(entry));
    if (this.owner !== owner || this.readOnly || !ok.confirmed) return;
    try {
      const result = await window.termina.deleteEntry(owner, entry.relPath);
      if (this.owner !== owner) return;
      this.toastIfFailed(result);
    } catch (err) {
      toast(`could not delete: ${(err as Error).message}`, "error");
      return;
    }
    // The watcher fires file:deleted, which closes any open editor tab.
    await this.refresh();
  }
}
