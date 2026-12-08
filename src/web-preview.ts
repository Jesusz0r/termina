/**
 * Web Preview tab surface.
 *
 * Owns only DOM and measurement: the URL toolbar, desktop/mobile presets, the
 * inspector toggle, the staged-element bar, and the host rectangle whose
 * measured bounds position the native WebContentsView. Every action leaves
 * through a callback; main owns the preview lifecycle and the native view.
 */
import type {
  WebPreviewBounds,
  WebPreviewPickedElement,
  WebPreviewSendResult,
  WebPreviewState,
  WebPreviewViewport,
} from "../shared/types";
import { normalizePreviewUrl } from "../shared/web-preview";
import { toast } from "./components/modals";

export interface WebPreviewPaneCallbacks {
  onNavigate(previewId: string, url: string): void;
  onReload(previewId: string): void;
  onSetInspect(previewId: string, enabled: boolean): void;
  onSetBounds(previewId: string, bounds: WebPreviewBounds): void;
  onSendSelection(previewId: string, note: string): Promise<WebPreviewSendResult>;
}

const INVISIBLE_BOUNDS: WebPreviewBounds = { x: 0, y: 0, width: 0, height: 0, visible: false };

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function tabLabel(url: string): string {
  try {
    return new URL(url).host || "web preview";
  } catch {
    return "web preview";
  }
}

export class WebPreviewPane {
  readonly element: HTMLElement;
  private readonly callbacks: WebPreviewPaneCallbacks;
  private readonly urlForm: HTMLFormElement;
  private readonly urlInput: HTMLInputElement;
  private readonly reloadButton: HTMLButtonElement;
  private readonly viewportButton: HTMLButtonElement;
  private readonly inspectButton: HTMLButtonElement;
  private readonly errorsEl: HTMLElement;
  private readonly pickedBar: HTMLElement;
  private readonly pickedSummary: HTMLElement;
  private readonly noteInput: HTMLInputElement;
  private readonly sendButton: HTMLButtonElement;
  private readonly stage: HTMLElement;
  private readonly host: HTMLElement;
  private observer: ResizeObserver | null = null;
  private state: WebPreviewState | null = null;
  private picked: WebPreviewPickedElement | null = null;
  private viewport: WebPreviewViewport = "desktop";
  private suspended = false;
  private hidden = true;
  private sending = false;
  private disposed = false;
  private boundsRaf = 0;
  private lastReported = "";

  constructor(callbacks: WebPreviewPaneCallbacks) {
    this.callbacks = callbacks;
    this.element = element("div", "web-preview-pane");
    this.element.hidden = true;

    const toolbar = element("div", "web-preview-toolbar");
    this.urlForm = document.createElement("form");
    this.urlForm.className = "web-preview-url-form";
    this.urlInput = element("input", "web-preview-url");
    this.urlInput.type = "text";
    this.urlInput.placeholder = "http://localhost:3000";
    this.urlInput.setAttribute("aria-label", "Preview URL");
    this.urlInput.autocomplete = "off";
    this.urlInput.spellcheck = false;
    const goButton = element("button", "web-preview-btn", "Go");
    goButton.type = "submit";
    this.urlForm.append(this.urlInput, goButton);

    this.reloadButton = element("button", "web-preview-btn", "↻");
    this.reloadButton.type = "button";
    this.reloadButton.title = "Reload the preview";
    this.reloadButton.setAttribute("aria-label", "Reload the preview");

    this.viewportButton = element("button", "web-preview-btn", "Desktop");
    this.viewportButton.type = "button";
    this.viewportButton.title = "Toggle the mobile 390px viewport";
    this.viewportButton.setAttribute("aria-pressed", "false");

    this.inspectButton = element("button", "web-preview-btn", "Inspect");
    this.inspectButton.type = "button";
    this.inspectButton.title = "Pick an element in the preview";
    this.inspectButton.setAttribute("aria-pressed", "false");

    this.errorsEl = element("span", "web-preview-errors");
    this.errorsEl.hidden = true;
    toolbar.append(this.urlForm, this.reloadButton, this.viewportButton, this.inspectButton, this.errorsEl);

    this.pickedBar = element("div", "web-preview-picked");
    this.pickedBar.hidden = true;
    this.pickedSummary = element("div", "web-preview-picked-summary");
    this.noteInput = element("input", "web-preview-note");
    this.noteInput.type = "text";
    this.noteInput.placeholder = "Optional instruction for the agent...";
    this.noteInput.setAttribute("aria-label", "Optional instruction for the agent");
    this.sendButton = element("button", "web-preview-btn primary", "Send to terminal");
    this.sendButton.type = "button";
    const dismissButton = element("button", "web-preview-btn", "Dismiss");
    dismissButton.type = "button";
    this.pickedBar.append(this.pickedSummary, this.noteInput, this.sendButton, dismissButton);

    this.stage = element("div", "web-preview-stage");
    this.host = element("div", "web-preview-host");
    this.stage.append(this.host);

    this.element.append(toolbar, this.pickedBar, this.stage);

    this.urlForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const normalized = normalizePreviewUrl(this.urlInput.value);
      if (!normalized.ok) {
        toast(normalized.error, "warning");
        return;
      }
      if (!this.state) return;
      this.urlInput.value = normalized.url;
      this.callbacks.onNavigate(this.state.previewId, normalized.url);
    });
    this.reloadButton.addEventListener("click", () => {
      if (this.state) this.callbacks.onReload(this.state.previewId);
    });
    this.viewportButton.addEventListener("click", () => {
      this.viewport = this.viewport === "desktop" ? "mobile" : "desktop";
      this.stage.classList.toggle("mobile", this.viewport === "mobile");
      this.viewportButton.textContent = this.viewport === "mobile" ? "Mobile 390px" : "Desktop";
      this.viewportButton.setAttribute("aria-pressed", String(this.viewport === "mobile"));
      this.syncBounds();
    });
    this.inspectButton.addEventListener("click", () => {
      if (!this.state) return;
      this.callbacks.onSetInspect(this.state.previewId, !this.state.inspecting);
    });
    this.sendButton.addEventListener("click", () => void this.sendPicked());
    dismissButton.addEventListener("click", () => this.clearPicked());
    window.addEventListener("resize", this.onWindowResize);
    try {
      this.observer = new ResizeObserver(() => this.syncBounds());
      this.observer.observe(this.host);
    } catch {
      /* ResizeObserver unavailable in minimal test DOM */
    }
  }

  /** Make this preview the visible tab and start reporting its bounds. */
  showPreview(state: WebPreviewState): void {
    if (this.disposed) return;
    const changedPreview = this.state?.previewId !== state.previewId;
    this.state = state;
    this.hidden = false;
    this.element.hidden = false;
    if (changedPreview) {
      this.lastReported = "";
      this.clearPicked();
    }
    this.renderState();
    this.syncBounds();
  }

  /** Hide the native view without closing it (the tab stays alive). */
  hideView(): void {
    this.hidden = true;
    this.report(INVISIBLE_BOUNDS);
  }

  updateState(state: WebPreviewState): void {
    if (this.disposed) return;
    if (this.state && this.state.previewId !== state.previewId) return;
    this.state = state;
    this.renderState();
  }

  showPicked(picked: WebPreviewPickedElement): void {
    if (this.disposed) return;
    if (this.state && this.state.previewId !== picked.previewId) return;
    this.picked = picked;
    this.pickedBar.hidden = false;
    const text = picked.text ? ` “${picked.text.slice(0, 80)}”` : "";
    this.pickedSummary.textContent = `${picked.hasScreenshot ? "📷 " : ""}<${picked.tag}> ${picked.selector}${text}`;
    this.pickedSummary.title = picked.selector;
    this.noteInput.value = "";
    this.noteInput.focus();
    this.renderState();
  }

  /** Native views composite above every overlay, so overlays suspend them. */
  setSuspended(suspended: boolean): void {
    if (this.suspended === suspended) return;
    this.suspended = suspended;
    this.syncBounds();
  }

  /** Coalesce measurement bursts into one bounds push per frame. */
  syncBounds(): void {
    if (this.disposed || this.boundsRaf) return;
    this.boundsRaf = requestAnimationFrame(() => {
      this.boundsRaf = 0;
      this.measure();
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.boundsRaf) cancelAnimationFrame(this.boundsRaf);
    this.boundsRaf = 0;
    this.observer?.disconnect();
    this.observer = null;
    window.removeEventListener("resize", this.onWindowResize);
  }

  private readonly onWindowResize = (): void => this.syncBounds();

  private measure(): void {
    const state = this.state;
    if (!state) return;
    if (this.hidden || this.suspended || this.element.hidden || !this.host.isConnected) {
      this.report(INVISIBLE_BOUNDS);
      return;
    }
    const rect = this.host.getBoundingClientRect();
    const width = Math.max(0, rect.width);
    const height = Math.max(0, rect.height);
    this.report({
      x: rect.left,
      y: rect.top,
      width,
      height,
      visible: width >= 1 && height >= 1,
    });
  }

  private report(bounds: WebPreviewBounds): void {
    const state = this.state;
    if (!state) return;
    const key = `${bounds.x}|${bounds.y}|${bounds.width}|${bounds.height}|${bounds.visible ? 1 : 0}`;
    if (key === this.lastReported) return;
    this.lastReported = key;
    this.callbacks.onSetBounds(state.previewId, bounds);
  }

  private renderState(): void {
    const state = this.state;
    if (!state) return;
    if (document.activeElement !== this.urlInput) this.urlInput.value = state.url;
    this.urlInput.title = state.url;
    this.inspectButton.classList.toggle("active", state.inspecting);
    this.inspectButton.setAttribute("aria-pressed", String(state.inspecting));
    this.errorsEl.hidden = state.errorCount === 0;
    this.errorsEl.textContent = `${state.errorCount} error${state.errorCount === 1 ? "" : "s"}`;
    this.sendButton.disabled = !state.canSend || !this.picked || this.sending;
    this.sendButton.title = state.sendHint ?? (this.picked ? "Attach this selection to the active terminal" : "Pick an element first");
    this.urlInput.setAttribute("aria-label", `Preview URL for ${state.title || tabLabel(state.url)}`);
  }

  private async sendPicked(): Promise<void> {
    const state = this.state;
    const picked = this.picked;
    if (!state || !picked || this.sending) return;
    this.sending = true;
    this.renderState();
    try {
      const result = await this.callbacks.onSendSelection(state.previewId, this.noteInput.value.trim());
      if (result.ok) {
        this.clearPicked();
        toast(result.attachedImage ? "Screenshot attached to the terminal" : "Selection sent to the terminal", "info");
      } else {
        toast(result.error ?? "Could not send the selection", "error");
      }
    } catch (error) {
      toast(`Could not send the selection: ${(error as Error).message}`, "error");
    } finally {
      this.sending = false;
      this.renderState();
    }
  }

  private clearPicked(): void {
    this.picked = null;
    this.pickedBar.hidden = true;
    this.pickedSummary.textContent = "";
    this.noteInput.value = "";
    this.renderState();
  }
}
