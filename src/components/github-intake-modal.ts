/**
 * GitHub issue/PR intake modal: fetch a reference, preview the bounded bundle,
 * then send it to the agent terminal or import selected items to the Plan Board.
 *
 * GitHub content is untrusted external input. Every node here is built with
 * createElement/textContent; never innerHTML, outerHTML, or insertAdjacentHTML.
 */

import type { GithubIntakeBundle, GithubIntakeItem } from "../../shared/types";
import { toast } from "./modals";

export interface GithubIntakeModalOptions {
  projectId: string;
  terminalId: string | null;
  initialRef?: string;
  onDone?: (result: { kind: "terminal" | "plan"; terminalId: string; imported?: number }) => void;
}

let githubModalSeq = 0;

/** Text-bearing span; untrusted text only ever lands in textContent. */
function span(className: string, text: string): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = className;
  el.textContent = text;
  return el;
}

export function showGithubIntakeModal(opts: GithubIntakeModalOptions): void {
  const root = document.getElementById("modal-root")!;
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.tabIndex = -1;

  const modal = document.createElement("div");
  modal.className = "modal github-modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");

  const titleEl = document.createElement("div");
  titleEl.className = "modal-title";
  titleEl.id = `github-modal-title-${++githubModalSeq}`;
  titleEl.textContent = "Import from GitHub";
  modal.setAttribute("aria-labelledby", titleEl.id);

  const body = document.createElement("div");
  body.className = "modal-body";

  const fetchRow = document.createElement("div");
  fetchRow.className = "github-modal-fetch-row";
  const fetchInput = document.createElement("input");
  fetchInput.type = "text";
  fetchInput.placeholder = "https://github.com/owner/repo/issues/123, owner/repo#123, or #123";
  fetchInput.setAttribute("aria-label", "GitHub issue or PR reference");
  const fetchBtn = document.createElement("button");
  fetchBtn.type = "button";
  fetchBtn.className = "modal-btn primary";
  fetchBtn.textContent = "Fetch";
  fetchRow.append(fetchInput, fetchBtn);

  const errorEl = document.createElement("div");
  errorEl.className = "github-modal-error";
  errorEl.hidden = true;

  const preview = document.createElement("div");
  preview.className = "github-modal-preview";
  preview.hidden = true;
  // The stylesheet gives the preview `display: flex`, which beats [hidden].
  preview.style.display = "none";

  const instruction = document.createElement("input");
  instruction.type = "text";
  instruction.className = "github-modal-instruction";
  instruction.placeholder = "Optional prompt (e.g. Create a /plan to fix this)";

  body.append(fetchRow, errorEl, preview);
  modal.append(titleEl, body);

  const footer = document.createElement("div");
  footer.className = "modal-footer";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "modal-btn";
  cancelBtn.textContent = "Cancel";
  const sendBtn = document.createElement("button");
  sendBtn.type = "button";
  sendBtn.className = "modal-btn";
  sendBtn.textContent = "Send to Agent Terminal";
  sendBtn.disabled = true;
  const importBtn = document.createElement("button");
  importBtn.type = "button";
  importBtn.className = "modal-btn";
  importBtn.textContent = "Import to Plan Board";
  importBtn.disabled = true;
  footer.append(cancelBtn, sendBtn, importBtn);
  modal.append(footer);

  backdrop.append(modal);

  let bundle: GithubIntakeBundle | null = null;
  let checkboxRows: Array<{ checkbox: HTMLInputElement; item: GithubIntakeItem }> = [];
  let pending = false;
  let fetching = false;
  let closed = false;

  const checkedIndices = (): number[] =>
    checkboxRows.filter((row) => row.checkbox.checked).map((row) => row.item.index);

  const refreshActions = (): void => {
    const count = checkedIndices().length;
    fetchInput.disabled = pending;
    fetchBtn.disabled = pending;
    fetchBtn.textContent = fetching ? "Fetching…" : "Fetch";
    sendBtn.disabled = pending || bundle === null;
    importBtn.disabled = pending || bundle === null || count === 0;
    importBtn.textContent = bundle !== null && count > 0 ? `Import ${count} to Plan` : "Import to Plan Board";
    sendBtn.classList.toggle("primary", bundle?.defaultAction === "terminal");
    importBtn.classList.toggle("primary", bundle?.defaultAction === "plan");
  };

  const clearError = (): void => {
    errorEl.textContent = "";
    errorEl.hidden = true;
  };

  const showError = (message: string, needsAuth = false): void => {
    errorEl.textContent = needsAuth
      ? `${message} Sign in with "gh auth login" or set GITHUB_TOKEN.`
      : message;
    errorEl.hidden = false;
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    backdrop.remove();
    if (previous?.isConnected) previous.focus();
  };

  const renderPreview = (fetched: GithubIntakeBundle): void => {
    preview.replaceChildren();

    const meta = document.createElement("div");
    meta.className = "github-modal-meta";
    meta.append(
      span("github-modal-kind", fetched.kind === "pr" ? "PR" : "Issue"),
      span("github-modal-ref", fetched.ref),
      span("github-modal-state", fetched.state),
      span("muted", `@${fetched.author}`),
      span("muted", `${fetched.commentsCount} comments`),
    );
    if (fetched.truncated) meta.append(span("github-modal-truncated", "Truncated to 16 KiB"));
    preview.append(meta);

    const title = document.createElement("div");
    title.className = "github-modal-title";
    title.textContent = fetched.title;
    preview.append(title);

    checkboxRows = [];
    if (fetched.items.length === 0) {
      const note = document.createElement("p");
      note.className = "muted";
      note.textContent = "No file-scoped checklist items or review threads detected; ready to send to agent terminal.";
      preview.append(note);
    } else {
      const list = document.createElement("div");
      list.className = "github-modal-items";
      const anyPaths = fetched.items.some((item) => item.paths.length > 0);
      for (const item of fetched.items) {
        const label = document.createElement("label");
        label.className = "github-modal-item";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = item.paths.length > 0 || (!anyPaths && fetched.defaultAction === "plan");
        checkbox.addEventListener("change", refreshActions);
        const itemBody = document.createElement("span");
        itemBody.className = "github-modal-item-body";
        const text = document.createElement("span");
        text.textContent = item.text;
        itemBody.append(text);
        if (item.paths.length > 0) {
          const paths = document.createElement("span");
          paths.className = "github-modal-item-paths";
          for (const path of item.paths) paths.append(span("github-modal-path", path));
          itemBody.append(paths);
        }
        label.append(checkbox, itemBody);
        list.append(label);
        checkboxRows.push({ checkbox, item });
      }
      preview.append(list);
    }

    preview.append(instruction);
    preview.hidden = false;
    preview.style.display = "";
    refreshActions();
  };

  const runFetch = async (): Promise<void> => {
    if (pending) return;
    const value = fetchInput.value.trim();
    if (!value) {
      showError("Enter a GitHub issue or PR reference.");
      fetchInput.focus();
      return;
    }
    clearError();
    bundle = null;
    checkboxRows = [];
    preview.hidden = true;
    preview.style.display = "none";
    preview.replaceChildren();
    pending = true;
    fetching = true;
    refreshActions();
    try {
      const res = await window.termina.githubFetch(opts.projectId, value);
      if (closed) return;
      if (!res.ok) {
        showError(res.error, res.needsAuth === true);
        return;
      }
      bundle = res.bundle;
      renderPreview(res.bundle);
    } catch (err) {
      if (!closed) showError(err instanceof Error ? err.message : String(err));
    } finally {
      fetching = false;
      pending = false;
      if (!closed) refreshActions();
    }
  };

  const runSend = async (): Promise<void> => {
    const current = bundle;
    if (!current || pending) return;
    pending = true;
    refreshActions();
    try {
      const res = await window.termina.githubSendToTerminal(
        opts.terminalId ?? "",
        current.bundleId,
        instruction.value.trim() || undefined,
      );
      if (closed) return;
      if (!res.ok) {
        showError(res.error);
        return;
      }
      close();
      toast("Sent GitHub context to terminal");
      opts.onDone?.({ kind: "terminal", terminalId: res.terminalId });
    } catch (err) {
      if (!closed) showError(err instanceof Error ? err.message : String(err));
    } finally {
      pending = false;
      if (!closed) refreshActions();
    }
  };

  const runImport = async (): Promise<void> => {
    const current = bundle;
    if (!current || pending) return;
    const indices = checkedIndices();
    if (indices.length === 0) return;
    pending = true;
    refreshActions();
    try {
      const res = await window.termina.githubImportToPlan(opts.terminalId ?? "", current.bundleId, indices);
      if (closed) return;
      if (!res.ok) {
        showError(res.error);
        return;
      }
      close();
      toast(`Imported ${res.imported} task(s) to Plan Board`);
      opts.onDone?.({ kind: "plan", terminalId: res.terminalId, imported: res.imported });
    } catch (err) {
      if (!closed) showError(err instanceof Error ? err.message : String(err));
    } finally {
      pending = false;
      if (!closed) refreshActions();
    }
  };

  fetchBtn.addEventListener("click", () => {
    void runFetch();
  });
  fetchInput.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    void runFetch();
  });
  sendBtn.addEventListener("click", () => {
    void runSend();
  });
  importBtn.addEventListener("click", () => {
    void runImport();
  });
  cancelBtn.addEventListener("click", close);
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    close();
  });

  root.appendChild(backdrop);
  refreshActions();
  fetchInput.focus();
  const prefill = opts.initialRef?.trim();
  if (prefill) {
    fetchInput.value = prefill;
    void runFetch();
  }
}
