import * as monaco from "./monaco";
import { cssFontFamily } from "../shared/types";
import { buildHunkSpec, type ReviewHunkSpec } from "../shared/review-hunk";
import { languageForPath } from "./editor-language";

type HunkActions = {
  onAcceptHunk: (hunk: ReviewHunkSpec) => void;
  onRevertHunk: (hunk: ReviewHunkSpec) => void;
};

/** The slice of Monaco's ILineChange the hunk math needs. */
interface ReviewLineChange {
  originalStartLineNumber: number;
  originalEndLineNumber: number;
  modifiedStartLineNumber: number;
  modifiedEndLineNumber: number;
}

interface HunkModifiedEditor {
  getDomNode?(): HTMLElement | null;
  getScrollTop?(): number;
  getTopForLineNumber?(lineNumber: number): number;
  getLayoutInfo?(): { verticalScrollbarWidth?: number; overviewRuler?: { width?: number } };
  onDidScrollChange?(listener: () => void): { dispose(): void } | undefined;
  onDidLayoutChange?(listener: () => void): { dispose(): void } | undefined;
}

interface HunkDiffEditor {
  getLineChanges?(): ReviewLineChange[] | null;
  goToDiff?(direction: "next" | "previous"): void;
  onDidUpdateDiff?(listener: () => void): { dispose(): void } | undefined;
}

/** Owns a read-only Monaco diff and the models attached to it. */
export class ReadOnlyReviewDiff {
  private editor: monaco.editor.IStandaloneDiffEditor;
  private original: monaco.editor.ITextModel | null = null;
  private modified: monaco.editor.ITextModel | null = null;
  private path: string | null = null;
  private disposed = false;
  private hunkHandlers: HunkActions | null = null;
  private hunkOverlay: HTMLElement | null = null;
  private hunkListeners: Array<{ dispose(): void }> = [];

  constructor(private element: HTMLElement, private namespace: string, renderSideBySide = true) {
    this.editor = monaco.editor.createDiffEditor(element, {
      // Inherit Monaco's active application theme; creating a viewer must not reset it.
      fontSize: 13,
      fontFamily: cssFontFamily(""),
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      renderSideBySide,
      maxComputationTime: 5000,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
    });
  }

  setDiff(path: string, baseline: string, current: string): void {
    if (this.disposed) return;
    if (this.path === path && this.original && this.modified) {
      this.original.setValue(baseline);
      this.modified.setValue(current);
      return;
    }
    this.clear();
    const language = languageForPath(path);
    const prefix = `file:///review/${encodeURIComponent(this.namespace)}`;
    this.original = monaco.editor.createModel(baseline, language, monaco.Uri.parse(`${prefix}/original/${encodeURIComponent(path)}`));
    this.modified = monaco.editor.createModel(current, language, monaco.Uri.parse(`${prefix}/modified/${encodeURIComponent(path)}`));
    this.path = path;
    this.editor.setModel({ original: this.original, modified: this.modified });
  }

  clear(): void {
    if (this.disposed) return;
    this.clearHunkOverlay();
    this.editor.setModel(null);
    this.original?.dispose();
    this.modified?.dispose();
    this.original = null;
    this.modified = null;
    this.path = null;
  }

  focus(): void {
    if (!this.disposed) this.editor.getModifiedEditor().focus();
  }

  /** Jump to the next or previous diff when the Monaco build exposes it. */
  goToDiff(direction: "next" | "previous"): void {
    (this.editor as unknown as HunkDiffEditor).goToDiff?.(direction);
  }

  /**
   * Mount the per-hunk action pills over the modified pane, or tear them down
   * with null. Never touches Monaco view zones: those shift lines in the
   * side-by-side renderer.
   */
  setHunkActions(handlers: HunkActions | null): void {
    this.disposeHunkListeners();
    this.removeHunkOverlay();
    this.hunkHandlers = handlers;
    if (!handlers || this.disposed || typeof this.element.appendChild !== "function") return;
    const overlay = document.createElement("div");
    overlay.className = "review-hunk-overlay";
    this.element.appendChild(overlay);
    this.hunkOverlay = overlay;
    const diffEditor = this.editor as unknown as HunkDiffEditor;
    const modEditor = this.editor.getModifiedEditor() as unknown as HunkModifiedEditor;
    this.listen(diffEditor.onDidUpdateDiff, diffEditor);
    this.listen(modEditor.onDidScrollChange, modEditor);
    this.listen(modEditor.onDidLayoutChange, modEditor);
    this.renderHunkOverlay();
  }

  private listen(
    subscribe: ((listener: () => void) => { dispose(): void } | undefined) | undefined,
    owner: object,
  ): void {
    const subscription = subscribe?.call(owner, () => this.renderHunkOverlay());
    if (subscription) this.hunkListeners.push(subscription);
  }

  private renderHunkOverlay(): void {
    const overlay = this.hunkOverlay;
    const handlers = this.hunkHandlers;
    if (!overlay || !handlers) return;
    overlay.replaceChildren();
    if (this.disposed) return;
    const changes = (this.editor as unknown as HunkDiffEditor).getLineChanges?.() ?? [];
    const baselineText = this.original?.getValue();
    const currentText = this.modified?.getValue();
    if (baselineText === undefined || currentText === undefined || changes.length === 0) return;
    const modEditor = this.editor.getModifiedEditor() as unknown as HunkModifiedEditor;
    const elementRect = this.element.getBoundingClientRect?.() ?? { top: 0, right: 0, height: 0 };
    const modRect = modEditor?.getDomNode?.()?.getBoundingClientRect();
    const scrollTop = modEditor?.getScrollTop?.() ?? 0;
    const containerHeight = modRect?.height ?? elementRect.height;
    const layoutInfo = modEditor?.getLayoutInfo?.();
    // Keep the pills clear of Monaco's vertical scrollbar and overview ruler.
    const gutter = (layoutInfo?.verticalScrollbarWidth ?? 14) + (layoutInfo?.overviewRuler?.width ?? 14);
    const right = modRect ? Math.max(gutter + 8, elementRect.right - modRect.right + gutter + 8) : gutter + 8;
    let nextMinTop = 0;
    for (const change of changes) {
      let spec: ReviewHunkSpec;
      try {
        spec = buildHunkSpec(baselineText, currentText, change);
      } catch {
        continue;
      }
      const lineTop = modEditor?.getTopForLineNumber?.(Math.max(1, change.modifiedStartLineNumber || 1)) ?? 0;
      const top = lineTop - scrollTop + (modRect ? modRect.top - elementRect.top : 0);
      // Only materialize pills for hunks near the visible modified pane.
      if (containerHeight > 0 && (top < -32 || top > containerHeight)) continue;
      const clampedTop = Math.max(0, Math.min(top, Math.max(0, containerHeight - 28)));
      // Two hunks one line apart would overlap: stack the later pill below.
      const placedTop = Math.max(clampedTop, nextMinTop);
      if (containerHeight > 0 && placedTop > containerHeight - 12) continue;
      nextMinTop = placedTop + 26;
      const actions = document.createElement("div");
      actions.className = "review-hunk-actions";
      actions.style.top = `${placedTop}px`;
      actions.style.right = `${right}px`;
      actions.append(
        this.hunkButton("accept", "Accept", () => handlers.onAcceptHunk(spec)),
        this.hunkButton("revert", "Revert", () => handlers.onRevertHunk(spec)),
      );
      overlay.append(actions);
    }
  }

  private hunkButton(kind: "accept" | "revert", label: string, run: () => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `review-hunk-btn ${kind}`;
    button.textContent = label;
    // Keep Monaco from moving the caret or selection when the pill is pressed.
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      run();
    });
    return button;
  }

  private clearHunkOverlay(): void {
    this.hunkOverlay?.replaceChildren();
  }

  private removeHunkOverlay(): void {
    this.hunkOverlay?.remove();
    this.hunkOverlay = null;
  }

  private disposeHunkListeners(): void {
    for (const listener of this.hunkListeners.splice(0)) listener.dispose();
  }

  setFontSize(size: number): void {
    if (!this.disposed) this.editor.updateOptions({ fontSize: size });
  }

  setFontFamily(family: string): void {
    if (!this.disposed) this.editor.updateOptions({ fontFamily: cssFontFamily(family) });
  }

  setWordWrap(enabled: boolean): void {
    if (!this.disposed) this.editor.updateOptions({ wordWrap: enabled ? "on" : "off" });
  }

  dispose(): void {
    if (this.disposed) return;
    this.clear();
    this.disposeHunkListeners();
    this.removeHunkOverlay();
    this.hunkHandlers = null;
    this.editor.dispose();
    this.disposed = true;
  }
}
