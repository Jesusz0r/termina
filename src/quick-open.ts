/**
 * Quick Open (files), Content Search (grep), and Command Palette (commands and work) modal.
 * Triggered by View → Quick Open / Search File Contents / Command Palette.
 */
import { COMMAND_DEFINITIONS, QUICK_OPEN_TERMINAL_NOTE, type CommandId } from "../shared/commands";
import { detectGithubOmnibarRef } from "../shared/github-ref";
import type { ContentHit, WorkOverview } from "../shared/types";
import { searchWork, type WorkSearchTarget } from "./main/work-search";

export type QuickOpenMode = "all" | "files" | "actions" | "content";

interface SearchRow {
  kind: "file" | "content" | "command" | "work" | "github";
  key: string;
  label: string;
  detail: string;
  filePath?: string;
  githubRef?: string;
  line?: number;
  column?: number;
  matches?: number[];
  matchOffset?: number;
  matchLength?: number;
  work?: WorkSearchTarget;
}

const MODE_TABS: ReadonlyArray<{ mode: QuickOpenMode; label: string }> = [
  { mode: "all", label: "All" },
  { mode: "files", label: "Files" },
  { mode: "actions", label: "Commands" },
  { mode: "content", label: "Contents" },
];

/**
 * Render text with the matched characters wrapped in <mark>, one element per
 * consecutive run. Indices address the full match string; `offset` is where
 * `text` starts inside it (the basename within the relPath).
 */
const CONTENT_HINT = "Type a regular expression to search file contents.";
const CUT_SHORT = "No matches in the files searched. Results were cut short — refine and try again.";

export function contentSearchMessage(error: string): string {
  const text = error.replace(/^error:\s*/i, "");
  if (/unsafe regular expression/i.test(text)) {
    return "Unsafe regular expression. Use one simple repeat and no groups; escape parentheses to search for them.";
  }
  if (/invalid regular expression/i.test(text)) return "Invalid regular expression.";
  if (/pattern length/i.test(text)) return "Pattern must be 1–256 characters.";
  return text;
}

function rangeIndices(offset: number, length: number): number[] | undefined {
  if (length <= 0 || offset < 0) return undefined;
  const indices: number[] = [];
  const end = offset + length;
  for (let i = offset; i < end; i++) indices.push(i);
  return indices;
}

function canRestoreFocus(value: unknown): value is { focus(): void; isConnected: boolean } {
  if (!value || typeof value !== "object") return false;
  const el = value as { focus?: unknown; isConnected?: unknown };
  return typeof el.focus === "function" && typeof el.isConnected === "boolean";
}

function paintMatches(el: HTMLElement, text: string, indices: readonly number[] | undefined, offset: number): void {
  if (!indices || indices.length === 0) {
    el.textContent = text;
    return;
  }
  const hits = new Set<number>();
  for (const i of indices) {
    const local = i - offset;
    if (local >= 0 && local < text.length) hits.add(local);
  }
  if (hits.size === 0) {
    el.textContent = text;
    return;
  }
  let plain = "";
  let run = "";
  const flush = (): void => {
    if (plain) {
      el.appendChild(document.createTextNode(plain));
      plain = "";
    }
    if (run) {
      const mark = document.createElement("mark");
      mark.textContent = run;
      el.appendChild(mark);
      run = "";
    }
  };
  for (let i = 0; i < text.length; i++) {
    if (hits.has(i)) run += text[i];
    else {
      if (run) flush();
      plain += text[i];
    }
  }
  flush();
}

/**
 * Palette row detail: `category · shortcut`, with the terminal split
 * appended for Quick Open (its chord cycles models in a core terminal).
 * Pure so the split copy stays unit-testable without a modal.
 */
export function paletteRowDetail(command: CommandId, category: string, shortcut: string): string {
  const base = shortcut ? `${category} · ${shortcut}` : category;
  return command === "quick-open" ? `${base} · ${QUICK_OPEN_TERMINAL_NOTE}` : base;
}

const QUICK_OPEN_RESULTS_ID = "quick-open-results";

function optionId(index: number): string {
  return `quick-open-opt-${index}`;
}

export class QuickOpen {
  private root: HTMLElement | null = null;
  private modalEl: HTMLElement | null = null;
  private titleEl: HTMLElement | null = null;
  private input: HTMLInputElement | null = null;
  private modeTabs: Map<QuickOpenMode, HTMLButtonElement> = new Map();
  private statusEl: HTMLElement | null = null;
  private resultsEl: HTMLElement | null = null;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped per search. A slow old search never renders over a newer one. */
  private searchSeq = 0;
  /** The search currently awaiting IPC, or 0. Enter must not activate older rows. */
  private inflightSeq = 0;
  /** Query the current rows belong to. Stale rows are not activated. */
  private rowsQuery = "";
  private mode: QuickOpenMode = "files";
  private workOverview: WorkOverview | null = null;
  private workLoadSequence = 0;
  private workLoading = false;
  private workUnavailable = false;
  private workNavigationMessage: string | null = null;
  private allFileRows: SearchRow[] = [];
  private allFileQuery = "";
  private allFilesTruncated = false;
  private allFilesLoading = false;
  private allFilesError: string | null = null;
  private allFileLoadSeq = 0;
  private selected = 0;
  private rows: SearchRow[] = [];
  /** Focus to restore when the modal is cancelled, not when a row is opened. */
  private restoreFocus: { focus(): void; isConnected: boolean } | null = null;

  private onOpenFile: (relPath: string) => void = () => {};
  private onOpenContentHit: (relPath: string, line: number, column: number) => void = () => {};
  /** Mirror of the last content search, so the Explorer can list it persistently. */
  private onContentResults: (pattern: string, hits: ContentHit[], truncated: boolean, error?: string) => void = () => {};
  private onExecuteCommand: (command: CommandId) => void = () => {};
  private onOpenWork: (target: WorkSearchTarget, isCurrent: () => boolean) => Promise<boolean> = async () => false;
  private onOpenGithub: (ref: string) => void = () => {};
  private getShortcut: (command: CommandId) => string = () => "";
  /** Bumped by Explorer clear so a late modal result cannot repaint a dismissed listing. */
  private contentGeneration: () => number = () => 0;

  bind(handlers: {
    onOpenFile: (relPath: string) => void;
    onOpenContentHit: (relPath: string, line: number, column: number) => void;
    onContentResults: (pattern: string, hits: ContentHit[], truncated: boolean, error?: string) => void;
    onExecuteCommand: (command: CommandId) => void;
    onOpenWork: (target: WorkSearchTarget, isCurrent: () => boolean) => Promise<boolean>;
    onOpenGithub?: (ref: string) => void;
    getShortcut: (command: CommandId) => string;
    contentGeneration?: () => number;
  }): void {
    this.onOpenFile = handlers.onOpenFile;
    this.onOpenContentHit = handlers.onOpenContentHit;
    this.onContentResults = handlers.onContentResults;
    this.onExecuteCommand = handlers.onExecuteCommand;
    this.onOpenWork = handlers.onOpenWork;
    this.onOpenGithub = handlers.onOpenGithub ?? (() => {});
    this.getShortcut = handlers.getShortcut;
    this.contentGeneration = handlers.contentGeneration ?? (() => 0);
  }

  open(mode: QuickOpenMode): void {
    const active = document.activeElement;
    if (active !== this.input && canRestoreFocus(active)) this.restoreFocus = active;
    this.mode = mode;
    this.workNavigationMessage = null;
    this.selected = 0;
    this.rows = [];
    this.rowsQuery = "";
    this.allFileRows = [];
    this.allFileQuery = "";
    this.allFilesTruncated = false;
    this.allFilesLoading = false;
    this.allFilesError = null;
    // A mode switch must not paint the previous query's rows into this one.
    this.searchSeq++;
    this.workLoadSequence++;
    this.allFileLoadSeq++;
    this.inflightSeq = 0;
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.build();
    this.syncModeUI(mode);
    if (this.input) {
      this.input.value = "";
      this.input.removeAttribute("aria-invalid");
    }
    if (this.root) this.root.style.display = "flex";
    this.input?.focus();
    this.startModeSearch("");
  }

  private syncModeUI(mode: QuickOpenMode): void {
    this.modalEl?.classList.toggle("search-content", mode === "content");
    if (this.input) {
      this.input.placeholder = mode === "all"
        ? "Search files, run command, or paste GitHub Issue / PR…"
        : mode === "files"
          ? "Open a project file…"
          : mode === "content"
            ? "Regular expression…"
            : "Search commands, projects, tasks, or GitHub Issue / PR…";
    }
    const titleText = mode === "all"
      ? "Omnibar"
      : mode === "files"
        ? "Quick Open"
        : mode === "content"
          ? "Search Contents"
          : "Command Palette";
    if (this.titleEl) this.titleEl.textContent = titleText;
    for (const [tabMode, btn] of this.modeTabs) {
      const active = tabMode === mode;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    }
  }

  private startModeSearch(query: string): void {
    if (this.mode === "files") {
      void this.runFileSearch(query);
    } else if (this.mode === "content") {
      if (!query.trim()) this.showEmpty(CONTENT_HINT);
      else void this.runContentSearch(query);
    } else if (this.mode === "actions") {
      this.renderActions(query);
      void this.loadWorkOverview();
    } else {
      this.renderAll(query);
      void this.loadWorkOverview();
      void this.runAllFileSearch(query);
    }
  }

  private switchMode(nextMode: QuickOpenMode): void {
    if (this.mode === nextMode) {
      this.input?.focus();
      return;
    }
    const query = this.input?.value ?? "";
    this.mode = nextMode;
    this.workNavigationMessage = null;
    this.selected = 0;
    this.rows = [];
    this.rowsQuery = "";
    this.allFileRows = [];
    this.allFileQuery = "";
    this.allFilesTruncated = false;
    this.allFilesLoading = false;
    this.allFilesError = null;
    this.searchSeq++;
    this.workLoadSequence++;
    this.allFileLoadSeq++;
    this.inflightSeq = 0;
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.syncModeUI(nextMode);
    this.input?.removeAttribute("aria-invalid");
    this.input?.focus();
    this.startModeSearch(query);
  }

  /** Accept live updates from Attention's canonical work projection; never poll independently. */
  setWorkOverview(value: WorkOverview | null): void {
    this.workLoadSequence++;
    this.workOverview = value;
    this.workLoading = false;
    this.workUnavailable = value === null;
    if (this.root?.style.display !== "none") {
      if (this.mode === "actions") this.renderActions(this.input?.value ?? "");
      else if (this.mode === "all") this.renderAll(this.input?.value ?? "");
    }
  }

  /** Global work and commands remain valid across project activation. File results do not. */
  onProjectChange(): void {
    if (this.mode === "all") {
      this.allFileRows = [];
      this.allFileQuery = "";
      this.allFilesTruncated = false;
      this.allFilesError = null;
      this.allFileLoadSeq++;
      if (this.root?.style.display !== "none") {
        const query = this.input?.value ?? "";
        this.renderAll(query);
        void this.runAllFileSearch(query);
      }
      return;
    }
    if (this.mode !== "actions") this.close();
  }

  /** Hide the modal and drop an in-flight search or navigation. */
  close(): void {
    this.searchSeq++;
    this.workLoadSequence++;
    this.allFileLoadSeq++;
    this.inflightSeq = 0;
    this.allFilesLoading = false;
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    if (!this.root || this.root.style.display === "none") return;
    this.dismiss(true);
  }

  private build(): void {
    if (this.root) return;
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop search-modal";
    backdrop.style.display = "none";
    const modal = document.createElement("div");
    modal.className = "modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");

    const title = document.createElement("div");
    title.className = "modal-title";
    title.id = "quick-open-title";
    modal.setAttribute("aria-labelledby", title.id);

    const input = document.createElement("input");
    input.className = "search-input";
    input.type = "text";
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-haspopup", "listbox");
    input.setAttribute("aria-controls", QUICK_OPEN_RESULTS_ID);
    input.setAttribute("aria-labelledby", title.id);
    input.setAttribute("autocomplete", "off");
    input.setAttribute("autocapitalize", "off");
    input.setAttribute("spellcheck", "false");
    input.spellcheck = false;

    const tabs = document.createElement("div");
    tabs.className = "search-mode-tabs";
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Search scope");
    this.modeTabs.clear();
    for (const item of MODE_TABS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "search-mode-tab";
      btn.dataset.mode = item.mode;
      btn.textContent = item.label;
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", "false");
      btn.addEventListener("click", () => this.switchMode(item.mode));
      tabs.appendChild(btn);
      this.modeTabs.set(item.mode, btn);
    }

    const status = document.createElement("div");
    status.className = "search-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");

    const results = document.createElement("div");
    results.className = "search-results";
    results.id = QUICK_OPEN_RESULTS_ID;
    results.setAttribute("role", "listbox");
    results.setAttribute("aria-label", "Search results");

    modal.append(title, input, tabs, status, results);
    backdrop.appendChild(modal);
    document.getElementById("modal-root")!.appendChild(backdrop);
    this.root = backdrop;
    this.modalEl = modal;
    this.titleEl = title;
    this.input = input;
    this.statusEl = status;
    this.resultsEl = results;

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) this.dismiss(true);
    });
    input.addEventListener("keydown", (e) => {
      // The first Enter/Escape belongs to the IME, not the modal.
      if (e.isComposing || e.key === "Process") return;
      if (e.key === "Escape") {
        e.stopPropagation();
        this.dismiss(true);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        this.move(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        this.move(-1);
      } else if (e.key === "Home") {
        e.preventDefault();
        this.selectIndex(0);
      } else if (e.key === "End") {
        e.preventDefault();
        this.selectIndex(this.rows.length - 1);
      } else if (e.key === "Enter") {
        e.preventDefault();
        this.commit();
      }
    });
    input.addEventListener("input", () => {
      if (this.mode === "actions") {
        this.searchSeq++;
        this.inflightSeq = 0;
        this.workNavigationMessage = null;
        this.renderActions(input.value);
        return;
      }
      if (this.mode === "all") {
        this.searchSeq++;
        this.inflightSeq = 0;
        this.workNavigationMessage = null;
        this.renderAll(input.value);
        if (this.searchTimer) clearTimeout(this.searchTimer);
        this.searchTimer = setTimeout(() => {
          this.searchTimer = null;
          void this.runAllFileSearch(input.value);
        }, 120);
        return;
      }
      if (this.mode === "files") {
        const gh = this.githubRow(input.value);
        if (gh) {
          this.searchSeq++;
          this.inflightSeq = 0;
          this.rowsQuery = input.value;
          this.rows = [gh];
          this.selected = 0;
          this.renderRows(null);
          if (gh.githubRef && detectGithubOmnibarRef(input.value)?.isUrl) {
            if (this.searchTimer) {
              clearTimeout(this.searchTimer);
              this.searchTimer = null;
            }
            return;
          }
        }
      }
      if (this.searchTimer) clearTimeout(this.searchTimer);
      // Content search scans file bodies: debounce longer than name search.
      const delay = this.mode === "content" ? 250 : 150;
      this.searchTimer = setTimeout(() => {
        this.searchTimer = null;
        if (this.mode === "content") void this.runContentSearch(input.value);
        else void this.runFileSearch(input.value);
      }, delay);
    });
  }

  private dismiss(restore: boolean): void {
    this.searchSeq++;
    this.workLoadSequence++;
    this.allFileLoadSeq++;
    this.inflightSeq = 0;
    this.allFilesLoading = false;
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    if (this.root) this.root.style.display = "none";
    this.input?.setAttribute("aria-expanded", "false");
    this.input?.removeAttribute("aria-activedescendant");
    const target = this.restoreFocus;
    this.restoreFocus = null;
    if (restore && target?.isConnected) target.focus();
  }

  /** Run a debounced search now. Enter must not activate rows from the previous query. */
  private flushPendingSearch(): void {
    if (!this.searchTimer) return;
    clearTimeout(this.searchTimer);
    this.searchTimer = null;
    const value = this.input?.value ?? "";
    if (this.mode === "content") void this.runContentSearch(value);
    else if (this.mode === "files") void this.runFileSearch(value);
  }

  private commit(): void {
    const query = this.input?.value ?? "";
    const row = query === this.rowsQuery ? this.rows[this.selected] : undefined;
    if (this.mode === "all") {
      if (!row) return;
      if (row.kind === "work" && row.work) {
        void this.openWork(row.work);
        return;
      }
      this.dismiss(false);
      this.activate(row);
      return;
    }
    if (this.searchTimer) {
      if (row?.kind === "github") {
        this.dismiss(false);
        this.activate(row);
        return;
      }
      this.flushPendingSearch();
      return;
    }
    if (this.inflightSeq !== 0) return;
    if (!row) return;
    if (row.kind === "work" && row.work) { void this.openWork(row.work); return; }
    // A command can open this same modal in another mode. Dismiss the old one first.
    this.dismiss(false);
    this.activate(row);
  }

  private finishInflight(seq: number): void {
    if (this.inflightSeq === seq) this.inflightSeq = 0;
  }

  private optionEls(): HTMLElement[] {
    if (!this.resultsEl) return [];
    return [...this.resultsEl.querySelectorAll<HTMLElement>('[role="option"]')];
  }

  private move(delta: 1 | -1): void {
    if (this.rows.length === 0) return;
    this.selected = (this.selected + delta + this.rows.length) % this.rows.length;
    this.syncComboboxAria();
  }

  private selectIndex(index: number): void {
    if (this.rows.length === 0) return;
    this.selected = Math.max(0, Math.min(index, this.rows.length - 1));
    this.syncComboboxAria();
  }

  /** Keep highlight class, aria-selected, and aria-activedescendant in lockstep. */
  private syncComboboxAria(): void {
    const input = this.input;
    if (!input) return;
    const options = this.optionEls();
    const shown = options.length > 0;
    input.setAttribute("aria-expanded", shown ? "true" : "false");
    for (let i = 0; i < options.length; i++) {
      const selected = i === this.selected;
      options[i]!.classList.toggle("selected", selected);
      options[i]!.setAttribute("aria-selected", selected ? "true" : "false");
    }
    const active = shown ? options[this.selected] : undefined;
    if (active) {
      input.setAttribute("aria-activedescendant", active.id);
      if (typeof active.scrollIntoView === "function") active.scrollIntoView({ block: "nearest" });
    } else {
      input.removeAttribute("aria-activedescendant");
    }
  }

  private activate(row = this.rows[this.selected]): boolean {
    if (!row) return false;
    if (row.kind === "github" && row.githubRef) this.onOpenGithub(row.githubRef);
    else if (row.kind === "file") this.onOpenFile(row.filePath ?? row.key);
    else if (row.kind === "content") this.onOpenContentHit(row.filePath ?? row.key, row.line ?? 1, row.column ?? 1);
    else this.onExecuteCommand(row.key as CommandId);
    return true;
  }

  private githubRow(query: string): SearchRow | null {
    const gh = detectGithubOmnibarRef(query);
    if (!gh) return null;
    return {
      kind: "github",
      key: `github:${gh.ref}`,
      label: gh.label,
      detail: "GitHub Intake · Fetch & preview",
      githubRef: gh.ref,
    };
  }

  private matchingCommandRows(query: string): SearchRow[] {
    const q = query.trim().toLowerCase();
    // Renderer handlers only exist for renderer-scope commands; main-scope
    // commands stay in the menu (executing them here would silently no-op).
    return COMMAND_DEFINITIONS.filter(
      (d) =>
        d.scope === "renderer" &&
        (!q || d.label.toLowerCase().includes(q) || d.command.includes(q) || d.description.toLowerCase().includes(q)),
    ).map((d) => {
      const shortcut = this.getShortcut(d.command as CommandId);
      return { kind: "command", key: d.command, label: d.label, detail: paletteRowDetail(d.command as CommandId, d.category, shortcut) };
    });
  }

  private async runAllFileSearch(query: string): Promise<void> {
    if (typeof window === "undefined" || typeof window.termina?.searchFiles !== "function") return;
    const gh = detectGithubOmnibarRef(query);
    if (gh?.isUrl) {
      this.allFileRows = [];
      this.allFileQuery = query;
      this.allFilesTruncated = false;
      this.allFilesLoading = false;
      this.allFilesError = null;
      this.renderAll(query);
      return;
    }
    const seq = ++this.allFileLoadSeq;
    this.allFilesLoading = true;
    this.allFilesError = null;
    this.renderAll(query);
    try {
      const res = await window.termina.searchFiles(query, "quick-open");
      if (seq !== this.allFileLoadSeq || this.mode !== "all" || (this.input?.value ?? "") !== query) return;
      this.allFileQuery = query;
      this.allFilesTruncated = Boolean(res.truncated);
      this.allFilesLoading = false;
      this.allFileRows = res.entries.map((e) => ({
        kind: "file",
        key: `file:${e.relPath}`,
        filePath: e.relPath,
        label: e.relPath.split("/").pop() ?? e.relPath,
        detail: e.relPath,
        matches: e.matches,
      }));
      this.renderAll(query);
    } catch (err) {
      if (seq !== this.allFileLoadSeq || this.mode !== "all" || (this.input?.value ?? "") !== query) return;
      this.allFilesLoading = false;
      this.allFilesError = (err as Error).message;
      this.allFileRows = [];
      this.renderAll(query);
    }
  }

  private async runFileSearch(query: string): Promise<void> {
    const seq = ++this.searchSeq;
    this.inflightSeq = seq;
    try {
      const gh = this.githubRow(query);
      if (gh && detectGithubOmnibarRef(query)?.isUrl) {
        this.rowsQuery = query;
        this.selected = 0;
        this.rows = [gh];
        this.renderRows(null);
        return;
      }
      this.setStatus("Searching…");
      this.resultsEl?.replaceChildren();
      this.syncComboboxAria();
      let res;
      try {
        res = await window.termina.searchFiles(query, "quick-open");
      } catch (err) {
        if (seq !== this.searchSeq) return;
        this.rowsQuery = query;
        this.showEmpty((err as Error).message);
        return;
      }
      if (seq !== this.searchSeq || (this.input?.value ?? "") !== query) return;
      this.rowsQuery = query;
      this.selected = 0;
      const fileRows: SearchRow[] = res.entries.map((e) => ({
        kind: "file",
        key: e.relPath,
        filePath: e.relPath,
        label: e.relPath.split("/").pop() ?? e.relPath,
        detail: e.relPath,
        matches: e.matches,
      }));
      this.rows = gh ? [gh, ...fileRows] : fileRows;
      this.renderRows(res.truncated ? `${res.entries.length}+ files (refine to narrow)` : null);
    } finally {
      this.finishInflight(seq);
    }
  }

  private async runContentSearch(pattern: string): Promise<void> {
    const seq = ++this.searchSeq;
    this.inflightSeq = seq;
    const generation = this.contentGeneration();
    try {
      if (!pattern.trim()) {
        this.rows = [];
        this.selected = 0;
        this.rowsQuery = pattern;
        this.input?.removeAttribute("aria-invalid");
        this.showEmpty(CONTENT_HINT);
        return;
      }
      this.input?.removeAttribute("aria-invalid");
      this.setStatus("Searching…");
      this.resultsEl?.replaceChildren();
      this.syncComboboxAria();
      let res;
      try {
        res = await window.termina.searchContent(pattern, "modal");
      } catch (err) {
        if (seq !== this.searchSeq) return;
        this.rowsQuery = pattern;
        this.showEmpty((err as Error).message);
        return;
      }
      if (seq !== this.searchSeq || (this.input?.value ?? "") !== pattern) return;
      this.rowsQuery = pattern;
      if (res.error) {
        this.rows = [];
        this.selected = 0;
        const message = contentSearchMessage(res.error);
        this.input?.setAttribute("aria-invalid", "true");
        this.showEmpty(message);
        if (generation === this.contentGeneration()) this.onContentResults(pattern, [], false, message);
        return;
      }
      this.selected = 0;
      this.rows = res.hits.map((h) => ({
        kind: "content",
        key: h.relPath,
        filePath: h.relPath,
        line: h.line,
        column: h.column,
        label: h.text || "(empty line)",
        detail: `${h.relPath}:${h.line}:${h.column}`,
        matchOffset: h.matchOffset,
        matchLength: h.matchLength,
      }));
      const truncated = res.truncated ?? false;
      const note = this.rows.length === 0
        ? (truncated ? CUT_SHORT : null)
        : truncated
          ? `${this.rows.length}+ matches (refine to narrow)`
          : this.rows.length === 1 ? "1 match" : `${this.rows.length} matches`;
      this.renderRows(note);
      if (generation === this.contentGeneration()) this.onContentResults(pattern, res.hits, truncated);
    } finally {
      this.finishInflight(seq);
    }
  }

  private async loadWorkOverview(): Promise<void> {
    if (typeof window === "undefined" || typeof window.termina?.getWorkOverview !== "function") {
      this.workLoading = false;
      this.workUnavailable = false;
      return;
    }
    const sequence = ++this.workLoadSequence;
    this.workLoading = true;
    this.workUnavailable = false;
    if (this.mode === "actions") this.renderActions(this.input?.value ?? "");
    else if (this.mode === "all") this.renderAll(this.input?.value ?? "");
    try {
      const value = await window.termina.getWorkOverview();
      if (sequence !== this.workLoadSequence) return;
      this.setWorkOverview(value);
    } catch {
      if (sequence === this.workLoadSequence) this.setWorkOverview(null);
    }
  }

  private async openWork(target: WorkSearchTarget): Promise<void> {
    const sequence = ++this.searchSeq;
    this.inflightSeq = sequence;
    const isCurrent = (): boolean => sequence === this.searchSeq && this.root?.style.display !== "none";
    this.workNavigationMessage = "Opening work…";
    this.setStatus(this.workNavigationMessage);
    try {
      const opened = await this.onOpenWork(target, isCurrent);
      if (!isCurrent()) return;
      if (opened) this.dismiss(false);
      else {
        this.workNavigationMessage = "This work changed or closed. Search again to choose its current context.";
        this.setStatus(this.workNavigationMessage);
        this.input?.focus();
      }
    } catch {
      if (isCurrent()) {
        this.workNavigationMessage = "Work unavailable. Search again and try opening its current context.";
        this.setStatus(this.workNavigationMessage);
        this.input?.focus();
      }
    } finally {
      this.finishInflight(sequence);
    }
  }

  private renderAll(query: string): void {
    const previousKey = query === this.rowsQuery ? this.rows[this.selected]?.key : undefined;
    this.rowsQuery = query;
    const q = query.trim();
    const gh = this.githubRow(query);
    const commandRows = this.matchingCommandRows(query);
    const work = this.workOverview ? searchWork(this.workOverview, query) : { rows: [], truncated: false };
    const workRows: SearchRow[] = work.rows.map((row) => ({
      kind: "work",
      key: `work:${JSON.stringify(row.target)}`,
      label: row.label,
      detail: row.detail,
      work: row.target,
    }));
    const fileRows = this.allFileQuery === query ? this.allFileRows : [];

    if (q) {
      const topFiles = fileRows.slice(0, 6);
      const restFiles = fileRows.slice(6, 20);
      this.rows = [
        ...(gh ? [gh] : []),
        ...topFiles,
        ...commandRows.slice(0, 10),
        ...workRows.slice(0, 10),
        ...restFiles,
      ];
    } else {
      this.rows = [
        ...fileRows.slice(0, 8),
        ...commandRows,
        ...workRows,
      ];
    }

    const previousIndex = previousKey ? this.rows.findIndex((row) => row.key === previousKey) : -1;
    this.selected = previousIndex >= 0 ? previousIndex : 0;

    let note: string | null = this.workNavigationMessage;
    if (!note && this.allFilesLoading && this.rows.length === 0) note = "Searching…";
    else if (!note && this.allFilesError && fileRows.length === 0 && !gh) note = this.allFilesError;
    else if (!note && this.allFilesTruncated && fileRows.length > 0) note = "Showing top file, command, and task matches. Switch tabs to narrow.";
    else if (!note && this.workUnavailable && this.rows.length > 0) note = "Projects and tasks unavailable. Files and commands still available.";
    this.renderRows(note);
  }

  private renderActions(query: string): void {
    const q = query.trim().toLowerCase();
    const previousKey = query === this.rowsQuery ? this.rows[this.selected]?.key : undefined;
    this.rowsQuery = query;
    const gh = this.githubRow(query);
    const commandRows = this.matchingCommandRows(query);
    const work = this.workOverview ? searchWork(this.workOverview, query) : { rows: [], truncated: false };
    const workRows: SearchRow[] = work.rows.map((row) => ({
      kind: "work",
      key: `work:${JSON.stringify(row.target)}`,
      label: row.label,
      detail: row.detail,
      work: row.target,
    }));
    this.rows = q
      ? [...(gh ? [gh] : []), ...workRows, ...commandRows]
      : [...commandRows, ...workRows];
    const previousIndex = this.rows.findIndex((row) => row.key === previousKey);
    this.selected = previousIndex >= 0 ? previousIndex : 0;
    this.renderRows(this.workNavigationMessage ?? (this.workUnavailable ? "Projects and tasks unavailable. Commands still available."
      : this.workLoading ? "Loading projects and tasks…"
      : work.truncated ? "50+ project/task results. Refine your search to find more work." : null));
  }

  private setStatus(message: string): void {
    if (this.statusEl) this.statusEl.textContent = message;
  }

  private renderRows(note: string | null): void {
    const list = this.resultsEl;
    if (!list) return;
    this.setStatus(note ?? (this.rows.length === 0 ? "No matches." : ""));
    list.replaceChildren();
    if (this.rows.length === 0) {
      this.syncComboboxAria();
      return;
    }
    for (const [i, row] of this.rows.entries()) {
      const el = document.createElement("div");
      el.className = "search-hit clickable"
        + (i === this.selected ? " selected" : "")
        + (row.kind === "work" ? " search-work" : "")
        + (row.kind === "github" ? " search-github" : "");
      el.id = optionId(i);
      el.setAttribute("role", "option");
      el.setAttribute("aria-selected", i === this.selected ? "true" : "false");
      const text = document.createElement("span");
      text.className = "search-text";
      text.title = row.label;
      const indices = row.kind === "content"
        ? rangeIndices(row.matchOffset ?? 0, row.matchLength ?? 0)
        : row.matches;
      const offset = row.kind === "file" ? row.detail.length - row.label.length : 0;
      paintMatches(text, row.label, indices, offset);
      const detail = document.createElement("span");
      detail.className = "search-path";
      detail.title = row.detail;
      paintMatches(detail, row.detail, row.kind === "file" ? row.matches : undefined, 0);
      el.append(text, detail);
      el.addEventListener("click", () => {
        this.selected = i;
        this.commit();
      });
      list.appendChild(el);
    }
    this.syncComboboxAria();
  }

  private showEmpty(message: string): void {
    this.rows = [];
    this.setStatus(message);
    this.resultsEl?.replaceChildren();
    this.syncComboboxAria();
  }
}
