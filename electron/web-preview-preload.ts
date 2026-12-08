/**
 * Isolated preload for localhost preview pages.
 *
 * It exposes nothing to the page (no contextBridge) and imports only
 * ipcRenderer. The element inspector lives entirely in this script: a closed
 * shadow root paints the highlight, capture-phase listeners pick the element,
 * and the result crosses to main as plain JSON on a one-way channel.
 */
import { ipcRenderer } from "electron";

const HIGHLIGHT_STYLE = {
  position: "fixed",
  pointerEvents: "none",
  border: "2px solid #7aa2f7",
  background: "rgba(122, 162, 247, 0.14)",
  zIndex: "2147483647",
  boxSizing: "border-box",
  display: "none",
  left: "0",
  top: "0",
  width: "0",
  height: "0",
} as const;

let inspecting = false;
let highlightHost: HTMLDivElement | null = null;
let highlightBox: HTMLDivElement | null = null;

/** Prefer the platform escaper; fall back to CSS identifier escaping. */
function escapeIdentifier(value: string): string {
  const escape = (globalThis as { CSS?: { escape?: (raw: string) => string } }).CSS?.escape;
  if (typeof escape === "function") return escape(value);
  return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

function uniqueId(element: Element): string | null {
  const id = element.getAttribute("id");
  if (!id) return null;
  try {
    return document.querySelectorAll(`#${escapeIdentifier(id)}`).length === 1 ? id : null;
  } catch {
    return null;
  }
}

/** Minimal selector: unique #id, else tag.classes / nth-of-type up to 5 levels. */
function computeSelector(element: Element): string {
  const parts: string[] = [];
  let node: Element | null = element;
  for (let depth = 0; node && depth < 5; depth += 1) {
    const current: Element = node;
    const id = uniqueId(current);
    if (id) {
      parts.unshift(`#${escapeIdentifier(id)}`);
      break;
    }
    let part = current.tagName.toLowerCase();
    for (const name of Array.from(current.classList).slice(0, 3)) {
      part += `.${escapeIdentifier(name)}`;
    }
    const parent = current.parentElement;
    if (parent) {
      const sameTag = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
      if (sameTag.length > 1) part += `:nth-of-type(${sameTag.indexOf(current) + 1})`;
    }
    parts.unshift(part);
    node = parent;
  }
  return parts.join(" > ");
}

function elementFromTarget(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null;
  if (highlightHost && (target === highlightHost || highlightHost.contains(target))) return null;
  return target;
}

function onMouseMove(event: MouseEvent): void {
  if (!inspecting || !highlightBox) return;
  const element = elementFromTarget(event.target);
  if (!element) return;
  const rect = element.getBoundingClientRect();
  const style = highlightBox.style;
  style.display = "block";
  style.left = `${rect.x}px`;
  style.top = `${rect.y}px`;
  style.width = `${rect.width}px`;
  style.height = `${rect.height}px`;
}

function onClick(event: MouseEvent): void {
  if (!inspecting) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  const element = elementFromTarget(event.target);
  if (!element) return;
  const rect = element.getBoundingClientRect();
  const payload = {
    selector: computeSelector(element),
    tag: element.tagName.toLowerCase(),
    text: (element instanceof HTMLElement ? element.innerText : element.textContent ?? "").slice(0, 300),
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
  };
  stopInspect();
  ipcRenderer.send("preview-view:picked", payload);
}

function onKeyDown(event: KeyboardEvent): void {
  if (!inspecting || event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  stopInspect();
  ipcRenderer.send("preview-view:cancel-inspect");
}

function startInspect(): void {
  if (inspecting) return;
  inspecting = true;
  highlightHost = document.createElement("div");
  const shadow = highlightHost.attachShadow({ mode: "closed" });
  highlightBox = document.createElement("div");
  Object.assign(highlightBox.style, HIGHLIGHT_STYLE);
  shadow.append(highlightBox);
  document.documentElement.append(highlightHost);
  document.addEventListener("mousemove", onMouseMove, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKeyDown, true);
}

function stopInspect(): void {
  if (!inspecting) return;
  inspecting = false;
  document.removeEventListener("mousemove", onMouseMove, true);
  document.removeEventListener("click", onClick, true);
  document.removeEventListener("keydown", onKeyDown, true);
  highlightHost?.remove();
  highlightHost = null;
  highlightBox = null;
}

ipcRenderer.on("preview-view:set-inspect", (_event, enabled: unknown) => {
  if (enabled === true) startInspect();
  else stopInspect();
});
