import type { WorkOverview } from "../../shared/types";
import { pathBasename } from "../../shared/types";
import { reorderPermutation } from "../../shared/tab-order";

/** Two-letter identity badge: `selt` → TE, `pi-editor` → PE. */
function projectMonogram(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length >= 2) return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

/** Persistent navigation only. Main owns projects and their factual work counts. */
export function createProjectRail(bindings: {
  container?: HTMLElement;
  list: HTMLElement;
  newProject: HTMLButtonElement;
  onActivate(projectId: string): void;
  onClose(projectId: string): void;
  onReorder(ids: string[]): void;
  onEmptyFocus?: () => void;
}): {
  upsert(project: { id: string; cwd: string }): HTMLElement;
  remove(projectId: string): void;
  setActive(projectId: string | null): void;
  setOverview(overview: WorkOverview | null): void;
  orderedIds(): string[];
  setOrder(ids: string[]): void;
  dispose(): void;
} {
  const { container, list, newProject } = bindings;
  if (container) container.hidden = true;
  const rows = new Map<string, {
    row: HTMLElement; select: HTMLButtonElement; monogram: HTMLElement; name: HTMLElement; path: HTMLElement;
    working: HTMLElement; attention: HTMLElement; close: HTMLButtonElement;
  }>();
  let facts = new Map<string, WorkOverview["projects"][number]>();
  let activeId: string | null = null;
  let disposed = false;

  function orderedIds(): string[] {
    return [...list.children].flatMap((element) => {
      const id = (element as HTMLElement).dataset.projectId;
      return id && rows.has(id) ? [id] : [];
    });
  }

  function paint(id: string): void {
    const entry = rows.get(id);
    if (!entry) return;
    const project = facts.get(id);
    entry.working.textContent = project ? `${project.working} working` : "Working unknown";
    entry.attention.textContent = project ? `${project.attentionCount} attention` : "Attention unknown";
    entry.attention.classList.toggle("has-attention", !!project?.attentionCount);
    entry.working.classList.toggle("has-work", !!project?.working);
    entry.row.classList.toggle("active", id === activeId);
    entry.select.setAttribute("aria-label", `Open project ${entry.name.textContent}`);
    entry.select.title = "Open project · Arrow keys to browse · Alt+Up/Down to reorder";
    if (id === activeId) entry.select.setAttribute("aria-current", "page");
    else entry.select.removeAttribute("aria-current");
  }

  const onClick = (event: MouseEvent): void => {
    if (disposed) return;
    const target = event.target as HTMLElement | null;
    const row = target?.closest<HTMLElement>(".project-tab");
    const id = row?.dataset.projectId;
    if (!id || !rows.has(id)) return;
    if (target?.closest(".tab-close")) bindings.onClose(id);
    else if (target?.closest(".project-select")) {
      bindings.onActivate(id);
    }
  };
  const onKey = (event: KeyboardEvent): void => {
    if (disposed) return;
    const target = (event.target as HTMLElement | null)?.closest<HTMLElement>(".project-select");
    const id = target?.closest<HTMLElement>(".project-tab")?.dataset.projectId;
    if (!id || !rows.has(id)) return;
    const ids = orderedIds();
    const index = ids.indexOf(id);
    const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!delta && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.altKey && delta) {
      const next = index + delta;
      if (next < 0 || next >= ids.length) return;
      const neighbor = rows.get(ids[next]!)!.row;
      const row = rows.get(id)!.row;
      if (delta < 0) list.insertBefore(row, neighbor);
      else list.insertBefore(neighbor, row);
      target.focus({ preventScroll: true });
      bindings.onReorder(orderedIds());
      return;
    }
    const next = event.key === "Home" ? 0 : event.key === "End" ? ids.length - 1
      : (index + delta + ids.length) % ids.length;
    rows.get(ids[next]!)?.select.focus();
  };
  list.addEventListener("click", onClick);
  list.addEventListener("keydown", onKey);

  return {
    upsert: (project) => {
      let entry = rows.get(project.id);
      if (!entry) {
        const row = document.createElement("div");
        row.className = "project-tab";
        row.dataset.projectId = project.id;
        const select = document.createElement("button");
        select.type = "button";
        select.className = "project-select";
        const monogram = document.createElement("span");
        monogram.className = "project-monogram";
        monogram.setAttribute("aria-hidden", "true");
        const name = document.createElement("span");
        name.className = "tab-name";
        const path = document.createElement("span");
        path.className = "project-path";
        path.id = `project-path-${project.id}`;
        const counts = document.createElement("span");
        counts.className = "project-counts";
        counts.id = `project-counts-${project.id}`;
        const working = document.createElement("span");
        working.className = "project-working";
        const attention = document.createElement("span");
        attention.className = "project-attention";
        counts.append(working, attention);
        select.setAttribute("aria-describedby", `${path.id} ${counts.id}`);
        select.append(monogram, name, path, counts);
        const close = document.createElement("button");
        close.type = "button";
        close.className = "tab-close";
        close.textContent = "×";
        close.setAttribute("aria-describedby", path.id);
        row.append(select, close);
        list.appendChild(row);
        entry = { row, select, monogram, name, path, working, attention, close };
        rows.set(project.id, entry);
      }
      if (container) container.hidden = false;
      const name = pathBasename(project.cwd) || project.cwd;
      entry.monogram.textContent = projectMonogram(name);
      entry.name.textContent = name;
      entry.name.title = project.cwd;
      entry.path.textContent = project.cwd;
      entry.close.setAttribute("aria-label", `Close project ${name}`);
      entry.close.title = `Close project ${project.cwd}`;
      paint(project.id);
      return entry.row;
    },
    remove: (id) => {
      const entry = rows.get(id);
      if (!entry) return;
      const focused = entry.row.contains(document.activeElement);
      entry.row.remove();
      rows.delete(id);
      facts.delete(id);
      if (container) container.hidden = rows.size === 0;
      if (focused) {
        const surviving = rows.get(orderedIds()[0] ?? "")?.select;
        if (surviving) surviving.focus();
        else if (!container?.hidden) newProject.focus();
        else bindings.onEmptyFocus?.();
      }
    },
    setActive: (id) => { activeId = id; for (const id of rows.keys()) paint(id); },
    setOverview: (overview) => {
      facts = new Map(overview?.projects.map((project) => [project.projectId, project]) ?? []);
      for (const id of rows.keys()) paint(id);
    },
    orderedIds,
    setOrder: (ids) => {
      const order = reorderPermutation(orderedIds(), ids);
      if (!order) return;
      const focused = list.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
      for (const id of order) list.appendChild(rows.get(id)!.row);
      focused?.focus({ preventScroll: true });
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      list.removeEventListener("click", onClick);
      list.removeEventListener("keydown", onKey);
      rows.clear(); facts.clear();
    },
  };
}
