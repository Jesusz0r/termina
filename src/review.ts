/**
 * Change Review: shows a Monaco diff (pre-run baseline vs current) for a file
 * the agent touched, with Revert / Accept / Open actions.
 */
import { stickyToast, toast } from "./components/modals";
import { ReadOnlyReviewDiff } from "./review-diff";
import { applyMonacoTheme } from "./editor";
import { pathBasename, type ProjectWorkspaceRef, type ThemeId } from "../shared/types";
import type { ReviewHunkSpec } from "../shared/review-hunk";

export class ReviewView {
  private container: HTMLElement;
  private diff: ReadOnlyReviewDiff;
  private nameEl: HTMLElement;
  private terminalId: string | null = null;
  private path: string | null = null;
  private owner: ProjectWorkspaceRef | null = null;
  private baseline: string | null | undefined = null;
  private currentText: string | undefined;
  private onOpenFile: (path: string, owner: ProjectWorkspaceRef) => void = () => {};
  private onAccepted: (path: string) => void = () => {};
  private onReverted: (path: string) => void = () => {};
  private onHidden: () => void = () => {};
  private onShown: () => void = () => {};
  private onSuggestCommit: (terminalId: string) => void = () => {};
  private commitBtn: HTMLButtonElement;
  /** Bumped on every show/hide. A stale load applies to nothing. */
  private loadSeq = 0;
  /** Latest live-file refresh requested for the open review. */
  private refreshVersion = 0;
  private pendingRefresh: {
    version: number;
    loadSeq: number;
    terminalId: string;
    path: string;
    owner: ProjectWorkspaceRef;
    content?: string;
    waiters: Array<() => void>;
  } | null = null;
  private refreshRunning = false;
  /** Guards against double-clicking a hunk pill while its RPC is in flight. */
  private hunkPending = false;

  constructor() {
    this.container = document.getElementById("review-container") as HTMLElement;
    this.nameEl = document.getElementById("review-filename") as HTMLElement;

    this.diff = new ReadOnlyReviewDiff(document.getElementById("review-diff") as HTMLElement, "review-view");

    document.getElementById("review-back")!.addEventListener("click", () => this.hide());
    this.commitBtn = document.getElementById("review-commit") as HTMLButtonElement;
    this.commitBtn.addEventListener("click", () => {
      if (this.terminalId) this.onSuggestCommit(this.terminalId);
    });
    document.getElementById("review-open")!.addEventListener("click", () => {
      if (this.path && this.owner) this.onOpenFile(this.path, this.owner);
    });
    document.getElementById("review-revert")!.addEventListener("click", () => void this.revert());
    document.getElementById("review-accept")!.addEventListener("click", () => this.accept());
    document.addEventListener("keydown", this.onKeydown);
  }

  /** Escape dismisses the review, Alt+↑/↓ walks hunks — unless a nested
   *  surface already handled it (Monaco's find widget calls preventDefault,
   *  an open modal owns the key) or focus sits in the terminal, where those
   *  keys belong to the agent TUI. */
  private onKeydown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || !this.isVisible) return;
    const target = event.target;
    if (target instanceof Element && (target.closest("#terminal-container") || target.closest("#modal-root"))) return;
    if (event.key === "Escape") {
      event.preventDefault();
      this.hide();
      return;
    }
    if ((event.key === "ArrowUp" || event.key === "ArrowDown")
      && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      event.preventDefault();
      this.diff.goToDiff(event.key === "ArrowUp" ? "previous" : "next");
    }
  };

  /** Sole writer of the pane's display style. */
  private setVisible(visible: boolean): void {
    this.container.style.display = visible ? "flex" : "none";
  }

  bind(handlers: { onOpenFile: (path: string, owner: ProjectWorkspaceRef) => void; onAccepted: (path: string) => void; onReverted: (path: string) => void; onHidden?: () => void; onShown?: () => void; onSuggestCommit?: (terminalId: string) => void }): void {
    this.onOpenFile = handlers.onOpenFile;
    this.onAccepted = handlers.onAccepted;
    this.onReverted = handlers.onReverted;
    this.onHidden = handlers.onHidden ?? (() => {});
    this.onShown = handlers.onShown ?? (() => {});
    this.onSuggestCommit = handlers.onSuggestCommit ?? (() => {});
  }

  setTheme(theme: ThemeId): void {
    applyMonacoTheme(theme);
  }

  setFontSize(size: number): void {
    this.diff.setFontSize(size);
  }

  setFontFamily(family: string): void {
    this.diff.setFontFamily(family);
  }

  setWordWrap(enabled: boolean): void {
    this.diff.setWordWrap(enabled);
  }

  get isVisible(): boolean {
    return this.container.style.display !== "none";
  }

  /** True when the review shows the given path. */
  matchesPath(path: string): boolean {
    return this.path === path;
  }

  matchesOwner(owner: ProjectWorkspaceRef): boolean {
    return this.owner?.projectId === owner.projectId && this.owner.workspaceId === owner.workspaceId;
  }

  /** Show the diff for a file the agent changed in the given terminal. */
  async show(terminalId: string, path: string, relPath: string, owner: ProjectWorkspaceRef): Promise<void> {
    const seq = ++this.loadSeq;
    const hint = document.getElementById("review-hint")!;
    hint.textContent = "loading…";
    let res;
    let current;
    try {
      res = await window.termina.reviewBaseline(terminalId, path);
      if (seq !== this.loadSeq) return;
      current = await window.termina.openFile(path, owner);
    } catch (err) {
      if (seq !== this.loadSeq) return;
      hint.textContent = (err as Error).message;
      toast(`could not load review: ${(err as Error).message}`, "error");
      return;
    }
    if (seq !== this.loadSeq) return;
    const deleted = res.status === "deleted" && !current.ok && typeof res.baseline === "string";
    if (!current.ok && !deleted) {
      hint.textContent = current.error;
      toast(`could not load ${relPath}: ${current.error}`, "error");
      return;
    }
    // Identity stages only after both loads succeed: a failed load for B must
    // leave A's name, path, and diff sides untouched — Revert acts on the
    // staged path, and matchesPath routes watcher pushes by it. The loadSeq
    // guard above already covers interleaved shows.
    this.terminalId = terminalId;
    this.path = path;
    this.owner = owner;
    this.nameEl.textContent = relPath;
    this.baseline = res.baseline;
    const currentText = current.ok && "content" in current ? current.content : "";

    this.setDiff(this.baseline ?? "", currentText);
    this.diff.setHunkActions(!deleted && typeof this.baseline === "string" ? {
      onAcceptHunk: (hunk) => void this.acceptHunk(hunk),
      onRevertHunk: (hunk) => void this.revertHunk(hunk),
    } : null);

    const openBtn = document.getElementById("review-open") as HTMLButtonElement;
    const revertBtn = document.getElementById("review-revert") as HTMLButtonElement;
    const acceptBtn = document.getElementById("review-accept") as HTMLButtonElement;
    openBtn.disabled = deleted;
    this.commitBtn.style.display = "";
    revertBtn.style.display = "";
    acceptBtn.style.display = "";
    revertBtn.disabled = res.baseline === undefined;
    acceptBtn.disabled = false;

    this.coverEditors(true);
    this.setVisible(true);
    this.onShown();
    if (deleted) {
      hint.textContent = "file deleted by the agent — reverting restores it";
    } else if (this.baseline === null && res.status === "created") {
      hint.textContent = "new file created by the agent — reverting deletes it";
    } else if (this.baseline === null) {
      hint.textContent = "no pre-run baseline captured — revert unavailable";
    } else {
      hint.textContent = "";
    }
  }

  /** Show the base-to-candidate diff for a worldline file. */
  async showCandidateDiff(comparisonId: string, label: "A" | "B", relPath: string, absPath: string): Promise<void> {
    const seq = ++this.loadSeq;
    this.terminalId = null;
    this.path = absPath;
    this.owner = null;
    this.nameEl.textContent = `${relPath}  ·  ${label}`;
    let base: { ok: boolean; content?: string; error?: string };
    let cand: { ok: boolean; content?: string; error?: string };
    try {
      [base, cand] = await Promise.all([
        window.termina.getWorldlineBaseFile(comparisonId, relPath),
        window.termina.getWorldlineFile(comparisonId, label, relPath),
      ]);
    } catch (err) {
      if (seq !== this.loadSeq) return;
      const hint = document.getElementById("review-hint")!;
      hint.textContent = `shared base → candidate ${label} — ${(err as Error).message}`;
      toast(`could not load candidate diff: ${(err as Error).message}`, "error");
      return;
    }
    if (seq !== this.loadSeq) return;
    this.setDiff(base.ok && base.content !== undefined ? base.content : "", cand.ok && cand.content !== undefined ? cand.content : "");
    this.diff.setHunkActions(null);
    const revertBtn = document.getElementById("review-revert") as HTMLButtonElement;
    const acceptBtn = document.getElementById("review-accept") as HTMLButtonElement;
    this.commitBtn.style.display = "none";
    revertBtn.style.display = "none";
    acceptBtn.style.display = "none";
    this.coverEditors(true);
    this.setVisible(true);
    this.onShown();
    const hint = document.getElementById("review-hint")!;
    hint.textContent = `shared base → candidate ${label}`;
    if (!base.ok || !cand.ok) hint.textContent = `shared base → candidate ${label} — ${base.error ?? cand.error ?? ""}`;
  }

  /** Show the A-to-B diff for a worldline file. */
  async showABDiff(comparisonId: string, relPath: string, aRoot: string | null): Promise<void> {
    const seq = ++this.loadSeq;
    this.terminalId = null;
    this.path = aRoot ? `${aRoot}/${relPath}` : null;
    this.owner = null;
    this.nameEl.textContent = `${relPath}  ·  A ⇄ B`;
    let a: { ok: boolean; content?: string; error?: string };
    let b: { ok: boolean; content?: string; error?: string };
    try {
      [a, b] = await Promise.all([
        window.termina.getWorldlineFile(comparisonId, "A", relPath),
        window.termina.getWorldlineFile(comparisonId, "B", relPath),
      ]);
    } catch (err) {
      if (seq !== this.loadSeq) return;
      const hint = document.getElementById("review-hint")!;
      hint.textContent = `A ⇄ B — ${(err as Error).message}`;
      toast(`could not load A ⇄ B diff: ${(err as Error).message}`, "error");
      return;
    }
    if (seq !== this.loadSeq) return;
    this.setDiff(a.ok && a.content !== undefined ? a.content : "", b.ok && b.content !== undefined ? b.content : "");
    this.diff.setHunkActions(null);
    const revertBtn = document.getElementById("review-revert") as HTMLButtonElement;
    const acceptBtn = document.getElementById("review-accept") as HTMLButtonElement;
    this.commitBtn.style.display = "none";
    revertBtn.style.display = "none";
    acceptBtn.style.display = "none";
    this.coverEditors(true);
    this.setVisible(true);
    this.onShown();
    const hint = document.getElementById("review-hint")!;
    hint.textContent = "candidate A (reference) → candidate B (alternative)";
    if (!a.ok || !b.ok) {
      hint.textContent = `A ⇄ B — ${a.error ?? b.error ?? ""}`;
      toast(a.error ?? b.error ?? "could not load A ⇄ B diff", "error");
    }
  }

  /** Build the diff models from two texts. */
  private setDiff(originalText: string, modifiedText: string): void {
    this.diff.setDiff(this.path ?? "", originalText, modifiedText);
    this.currentText = modifiedText;
    // Existing e2e seam stays owned by ReviewView, not the reusable renderer.
    (window as unknown as Record<string, unknown>).__reviewDebug = {
      original: originalText,
      modified: modifiedText,
    };
  }

  /** Refresh the modified side, coalescing rapid watcher pushes. */
  refreshCurrent(content?: string): Promise<void> {
    if (!this.path || !this.terminalId || !this.owner) return Promise.resolve();
    const version = ++this.refreshVersion;
    const path = this.path;
    const terminalId = this.terminalId;
    const owner = this.owner;
    const pending = this.pendingRefresh;
    const sameReview = pending !== null
      && pending.loadSeq === this.loadSeq
      && pending.terminalId === terminalId
      && pending.path === path
      && pending.owner.projectId === owner.projectId
      && pending.owner.workspaceId === owner.workspaceId;
    const request = sameReview
      ? pending
      : { version, loadSeq: this.loadSeq, terminalId, path, owner, content, waiters: [] };
    request.version = version;
    request.content = content;
    this.pendingRefresh = request;
    let resolveRefresh!: () => void;
    const result = new Promise<void>((resolve) => {
      resolveRefresh = resolve;
    });
    request.waiters.push(resolveRefresh);
    void this.drainRefreshes();
    return result;
  }

  private async drainRefreshes(): Promise<void> {
    if (this.refreshRunning) return;
    this.refreshRunning = true;
    try {
      while (this.pendingRefresh) {
        const request = this.pendingRefresh;
        this.pendingRefresh = null;
        const sameReview = (): boolean => this.loadSeq === request.loadSeq
          && this.terminalId === request.terminalId
          && this.path === request.path
          && this.owner?.projectId === request.owner.projectId
          && this.owner.workspaceId === request.owner.workspaceId;
        if (!sameReview()) {
          request.waiters.forEach((resolve) => resolve());
          continue;
        }
        let current: { ok: true; content: string } | { ok: true; preview: "image" | "pdf" } | { ok: false; error?: string };
        try {
          current = request.content !== undefined
            ? { ok: true, content: request.content }
            : await window.termina.openFile(request.path, request.owner);
        } catch (err) {
          if (request.version === this.refreshVersion && sameReview()) {
            toast(`could not refresh review: ${(err as Error).message}`, "error");
          }
          request.waiters.forEach((resolve) => resolve());
          continue;
        }
        if (request.version === this.refreshVersion && sameReview()) {
          if (!current.ok) {
            toast(`could not refresh review: ${current.error}`, "error");
          } else if ("content" in current) {
            this.setDiff(this.baseline ?? "", current.content);
            (document.getElementById("review-open") as HTMLButtonElement).disabled = false;
          }
        }
        request.waiters.forEach((resolve) => resolve());
      }
    } finally {
      this.refreshRunning = false;
      if (this.pendingRefresh) void this.drainRefreshes();
    }
  }

  async revert(): Promise<void> {
    if (!this.terminalId || !this.path) return;
    const targetPath = this.path;
    const targetOwner = this.owner;
    const preRevertContent = this.currentText;
    let res;
    try {
      res = await window.termina.reviewRevert(this.terminalId, targetPath);
    } catch (err) {
      toast(`revert failed: ${(err as Error).message}`, "error");
      return;
    }
    if (!res.ok) {
      toast(res.error ?? "revert failed", "error");
      return;
    }
    // The watcher updates the editor; refresh the diff to show the restored state.
    await this.refreshCurrent();
    this.onReverted(targetPath);

    if (preRevertContent !== undefined && targetOwner) {
      const filename = pathBasename(targetPath);
      let timer: ReturnType<typeof setTimeout> | null = null;
      const handle = stickyToast(
        `Reverted ${filename}`,
        "info",
        {
          label: "Undo",
          onClick: async () => {
            if (timer) clearTimeout(timer);
            handle.dismiss();
            try {
              const saveRes = await window.termina.saveFile(targetPath, preRevertContent, targetOwner);
              if (!saveRes.ok) {
                toast(saveRes.error ?? "could not undo revert", "error");
                return;
              }
              await this.refreshCurrent(preRevertContent);
              toast(`Restored changes to ${filename}`, "info");
            } catch (err) {
              toast(`could not undo revert: ${(err as Error).message}`, "error");
            }
          },
        },
      );
      timer = setTimeout(() => handle.dismiss(), 10000);
    }
  }

  /** Fold one hunk into the baseline; the last hunk finishes the review. */
  async acceptHunk(hunk: ReviewHunkSpec): Promise<void> {
    if (this.hunkPending || !this.path || !this.terminalId) return;
    const targetPath = this.path;
    const terminalId = this.terminalId;
    this.hunkPending = true;
    try {
      const res = await window.termina.reviewAcceptHunk(terminalId, targetPath, hunk);
      if (this.path !== targetPath || this.terminalId !== terminalId) return;
      if (!res.ok) {
        toast(res.error ?? "accept hunk failed", "error");
        return;
      }
      if (res.fullyAccepted) {
        this.onAccepted(targetPath);
        this.hide();
        return;
      }
      this.baseline = res.baseline ?? this.baseline;
      this.setDiff(this.baseline ?? "", this.currentText ?? "");
      toast(`Accepted hunk in ${pathBasename(targetPath)}`, "info");
    } catch (err) {
      if (this.path === targetPath && this.terminalId === terminalId) {
        toast(`accept hunk failed: ${(err as Error).message}`, "error");
      }
    } finally {
      this.hunkPending = false;
    }
  }

  /** Restore one hunk of the current file from the baseline. */
  async revertHunk(hunk: ReviewHunkSpec): Promise<void> {
    if (this.hunkPending || !this.path || !this.terminalId) return;
    const targetPath = this.path;
    const terminalId = this.terminalId;
    this.hunkPending = true;
    try {
      const res = await window.termina.reviewRevertHunk(terminalId, targetPath, hunk);
      if (this.path !== targetPath || this.terminalId !== terminalId) return;
      if (!res.ok) {
        toast(res.error ?? "revert hunk failed", "error");
        return;
      }
      await this.refreshCurrent();
      if (res.fullyReverted) {
        this.onReverted(targetPath);
        toast(`Reverted ${pathBasename(targetPath)}`, "info");
      } else {
        toast(`Reverted hunk in ${pathBasename(targetPath)}`, "info");
      }
    } catch (err) {
      if (this.path === targetPath && this.terminalId === terminalId) {
        toast(`revert hunk failed: ${(err as Error).message}`, "error");
      }
    } finally {
      this.hunkPending = false;
    }
  }

  accept(): void {
    if (!this.path) return;
    this.onAccepted(this.path);
    this.hide();
  }

  hide(): void {
    this.loadSeq++;
    this.refreshVersion++;
    this.setVisible(false);
    this.coverEditors(false);
    this.diff.setHunkActions(null);
    this.diff.clear();
    this.currentText = undefined;
    this.path = null;
    this.owner = null;
    this.terminalId = null;
    this.baseline = null;
    this.onHidden();
  }

  /** Cover the Monaco surfaces while the diff is open. Do not force the
   *  base editor visible when hiding: the project view owns the pane. */
  private coverEditors(cover: boolean): void {
    document.getElementById("right-pane")?.classList.toggle("review-open", cover);
  }

  resetForProject(): void {
    this.hide();
  }

  dispose(): void {
    document.removeEventListener("keydown", this.onKeydown);
    this.diff.dispose();
  }
}
