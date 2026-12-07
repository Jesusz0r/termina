import {
  CODE_FONT_FAMILIES,
  COMMAND_DEFINITIONS,
  DEFAULT_SHORTCUTS,
  defaultAppPreferences,
  type AppPreferences,
  type CodeFontFamily,
  type ShortcutCommand,
  type ThemeId,
} from "../shared/types";
import { normalizeAppPreferences } from "../shared/preferences";
import { formatShortcut, shortcutForEvent } from "./settings-shortcuts";

interface SettingsCallbacks {
  onChange: (preferences: AppPreferences) => void;
  /** "Reset all": persists defaults even over an unreadable prefs file. */
  onReset: (preferences: AppPreferences) => void;
  onOpen: () => void;
  onClose: (preferences: AppPreferences) => void;
  /** Re-fetch prefs after a boot/read failure. Not a persist path. */
  onRetryLoad: () => void;
}

const THEME_OPTIONS: Array<{ id: ThemeId; label: string; description: string }> = [
  { id: "dark", label: "Obsidian", description: "The default dark workspace" },
  { id: "atom", label: "Atom", description: "One Dark from the Atom editor" },
  { id: "light", label: "Paper", description: "A bright, low-glare workspace" },
  { id: "high-contrast", label: "Signal", description: "Strong contrast for clear edges" },
];

/** Preference fields that render as a checkbox. */
type BooleanPreferenceKey = {
  [K in keyof AppPreferences]: AppPreferences[K] extends boolean ? K : never;
}[keyof AppPreferences];

export class SettingsView {
  private preferences: AppPreferences;
  private backdrop: HTMLElement | null = null;
  private activeSection: "general" | "appearance" | "shortcuts" = "general";
  private recording: ShortcutCommand | null = null;
  private captureError: string | null = null;
  /** True when the boot prefs read has not succeeded. Do not treat defaults as saved. */
  private unavailable = false;

  constructor(private readonly callbacks: SettingsCallbacks) {
    this.preferences = defaultAppPreferences();
  }

  /** True while the modal covers the window. Shortcut capture owns the keys. */
  get isOpen(): boolean {
    return this.backdrop !== null;
  }

  open(preferences: AppPreferences | null): void {
    if (this.backdrop) {
      this.backdrop.focus();
      return;
    }
    this.unavailable = preferences === null;
    if (preferences) this.preferences = normalizeAppPreferences(preferences);
    this.recording = null;
    this.captureError = null;
    this.activeSection = "general";
    if (!this.unavailable) this.callbacks.onOpen();

    const backdrop = document.createElement("div");
    backdrop.className = "settings-backdrop";
    backdrop.tabIndex = -1;
    backdrop.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (this.recording) this.cancelRecording();
      else this.close();
    });
    backdrop.addEventListener("mousedown", (event) => {
      if (event.target !== backdrop) return;
      if (this.recording) this.cancelRecording();
      else this.close();
    });

    const modal = document.createElement("section");
    modal.className = "settings-modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "settings-title");
    backdrop.appendChild(modal);
    this.backdrop = backdrop;
    document.getElementById("modal-root")!.appendChild(backdrop);
    backdrop.focus();
    this.render(modal);
  }

  close(): void {
    if (!this.backdrop) return;
    const current = this.preferences;
    const unavailable = this.unavailable;
    this.backdrop.remove();
    this.backdrop = null;
    this.recording = null;
    // An unread session must not persist the constructor defaults as a patch.
    if (!unavailable) this.callbacks.onClose(current);
  }

  /** Apply a successful re-fetch. Unlocks the form if the modal is open. */
  setLoaded(preferences: AppPreferences): void {
    this.unavailable = false;
    this.preferences = normalizeAppPreferences(preferences);
    if (!this.backdrop) return;
    this.callbacks.onOpen();
    const modal = this.backdrop.querySelector(".settings-modal");
    if (modal instanceof HTMLElement) this.render(modal);
  }

  private notify(): void {
    this.callbacks.onChange(normalizeAppPreferences(this.preferences));
  }

  private cancelRecording(): void {
    if (!this.recording && !this.captureError) return;
    this.recording = null;
    this.captureError = null;
    const modal = this.backdrop?.querySelector(".settings-modal");
    if (modal instanceof HTMLElement) this.render(modal);
  }

  private render(modal: HTMLElement): void {
    modal.replaceChildren();

    const header = document.createElement("header");
    header.className = "settings-header";
    const heading = document.createElement("h2");
    heading.id = "settings-title";
    heading.textContent = "Settings";
    const close = document.createElement("button");
    close.className = "settings-close";
    close.type = "button";
    close.textContent = "×";
    close.title = "Close settings";
    close.setAttribute("aria-label", "Close settings");
    close.addEventListener("click", () => this.close());
    header.append(heading, close);
    modal.appendChild(header);

    if (this.unavailable) {
      this.renderUnavailable(modal);
      return;
    }

    const body = document.createElement("div");
    body.className = "settings-body";
    const nav = document.createElement("nav");
    nav.className = "settings-nav";
    for (const section of ["general", "appearance", "shortcuts"] as const) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `settings-nav-item${this.activeSection === section ? " active" : ""}`;
      button.textContent = section === "general" ? "General" : section === "appearance" ? "Appearance" : "Keyboard";
      button.addEventListener("click", () => {
        this.activeSection = section;
        this.captureError = null;
        this.render(modal);
      });
      nav.appendChild(button);
    }
    const main = document.createElement("main");
    main.className = "settings-content";
    if (this.activeSection === "general") this.renderGeneral(main);
    else if (this.activeSection === "appearance") this.renderAppearance(main);
    else this.renderShortcuts(main);
    body.append(nav, main);
    modal.appendChild(body);

    const footer = document.createElement("footer");
    footer.className = "settings-footer";
    const hint = document.createElement("span");
    hint.className = "settings-footer-hint";
    hint.textContent = "Changes apply immediately";
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "settings-reset";
    reset.textContent = "Reset all";
    reset.addEventListener("click", () => {
      this.preferences = defaultAppPreferences();
      this.recording = null;
      this.captureError = null;
      this.callbacks.onReset(normalizeAppPreferences(this.preferences));
      this.render(modal);
    });
    footer.append(hint, reset);
    modal.appendChild(footer);
  }

  private renderUnavailable(modal: HTMLElement): void {
    const banner = document.createElement("div");
    banner.className = "settings-load-banner";
    banner.setAttribute("role", "status");
    const text = document.createElement("span");
    text.textContent = "Could not load settings. Retry to use your saved preferences.";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "settings-load-retry";
    retry.textContent = "Retry";
    retry.addEventListener("click", () => this.callbacks.onRetryLoad());
    banner.append(text, retry);
    modal.appendChild(banner);
  }

  private renderGeneral(content: HTMLElement): void {
    content.appendChild(this.sectionHeading("General", "Behavior that applies across projects."));
    content.appendChild(this.checkRow(
      "autoOpenAgentFiles",
      "Open files the agent edits",
      "Automatically open a file in the editor when an agent starts editing it. Opens as a preview tab — edit, double-click, or Keep Open to pin it.",
    ));
    content.appendChild(this.sectionHeading("Notifications", "Native OS alerts for attention moments."));
    content.appendChild(this.checkRow(
      "notifyOnBlocked",
      "Agent needs attention",
      "Notify when an agent becomes blocked: waiting for approval, stalled, looping on a failing tool, waiting for the workspace, or exited mid-run.",
    ));
    content.appendChild(this.checkRow(
      "notifyOnVerify",
      "Verify finishes",
      "Notify when a test run ends with pass, fail, or timeout.",
    ));
    content.appendChild(this.checkRow(
      "notifyOnTaskDone",
      "Dispatched task finishes",
      "Notify when a Plan Board task dispatched to a worker completes or fails.",
    ));
    content.appendChild(this.checkRow(
      "notifyOnlyWhenUnfocused",
      "Only when Termina is not focused",
      "Skip notifications while the Termina window is in front.",
    ));
  }

  private checkRow(key: BooleanPreferenceKey, title: string, description: string): HTMLElement {
    const row = document.createElement("label");
    row.className = "settings-check-row";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.preferences[key];
    box.addEventListener("change", () => {
      this.preferences[key] = box.checked;
      this.notify();
    });
    const text = document.createElement("span");
    const strong = document.createElement("strong");
    strong.textContent = title;
    const small = document.createElement("small");
    small.textContent = description;
    text.append(strong, small);
    row.append(box, text);
    return row;
  }

  private renderAppearance(content: HTMLElement): void {
    content.appendChild(this.sectionHeading("Appearance", "Tune the surface without changing your project."));

    const themeGrid = document.createElement("div");
    themeGrid.className = "settings-theme-grid";
    for (const theme of THEME_OPTIONS) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `settings-theme-card${this.preferences.theme === theme.id ? " selected" : ""}`;
      button.dataset.theme = theme.id;
      const swatch = document.createElement("span");
      swatch.className = "theme-swatch";
      const label = document.createElement("strong");
      label.textContent = theme.label;
      const description = document.createElement("small");
      description.textContent = theme.description;
      button.append(swatch, label, description);
      button.addEventListener("click", () => {
        this.preferences.theme = theme.id;
        this.notify();
        this.render(this.backdrop!.querySelector(".settings-modal") as HTMLElement);
      });
      themeGrid.appendChild(button);
    }
    content.appendChild(this.settingGroup("Color system", themeGrid));

    const typeGroup = document.createElement("div");
    typeGroup.append(
      this.fontSizeRow("Editor font size", "editorFontSize"),
      this.fontSizeRow("Terminal font size", "terminalFontSize"),
      this.fontFamilyRow(),
    );
    content.appendChild(this.settingGroup("Type", typeGroup));

    const wrapRow = document.createElement("label");
    wrapRow.className = "settings-check-row";
    const wrap = document.createElement("input");
    wrap.type = "checkbox";
    wrap.checked = this.preferences.wordWrap;
    wrap.addEventListener("change", () => {
      this.preferences.wordWrap = wrap.checked;
      this.notify();
    });
    const wrapText = document.createElement("span");
    const wrapStrong = document.createElement("strong");
    wrapStrong.textContent = "Word wrap";
    const wrapSmall = document.createElement("small");
    wrapSmall.textContent = "Wrap long lines in the editor and review.";
    wrapText.append(wrapStrong, wrapSmall);
    wrapRow.append(wrap, wrapText);
    content.appendChild(wrapRow);

    const miniRow = document.createElement("label");
    miniRow.className = "settings-check-row";
    const minimap = document.createElement("input");
    minimap.type = "checkbox";
    minimap.checked = this.preferences.minimap;
    minimap.addEventListener("change", () => {
      this.preferences.minimap = minimap.checked;
      this.notify();
    });
    const miniText = document.createElement("span");
    const miniStrong = document.createElement("strong");
    miniStrong.textContent = "Show minimap";
    const miniSmall = document.createElement("small");
    miniSmall.textContent = "Keep the code map visible in the editor.";
    miniText.append(miniStrong, miniSmall);
    miniRow.append(minimap, miniText);
    content.appendChild(miniRow);
  }

  private fontSizeRow(label: string, key: "editorFontSize" | "terminalFontSize"): HTMLElement {
    const row = document.createElement("div");
    row.className = "settings-inline-control";
    const fontLabel = document.createElement("label");
    fontLabel.textContent = label;
    const fontValue = document.createElement("output");
    fontValue.textContent = `${this.preferences[key]}px`;
    const font = document.createElement("input");
    font.id = `settings-${key}`;
    fontLabel.htmlFor = font.id;
    font.type = "range";
    font.min = "10";
    font.max = "20";
    font.step = "1";
    font.value = String(this.preferences[key]);
    font.addEventListener("input", () => {
      this.preferences[key] = Number(font.value);
      fontValue.textContent = `${this.preferences[key]}px`;
      this.notify();
    });
    row.append(fontLabel, font, fontValue);
    return row;
  }

  private fontFamilyRow(): HTMLElement {
    const row = document.createElement("div");
    row.className = "settings-inline-control settings-font-family";
    const label = document.createElement("label");
    label.textContent = "Font family";
    const select = document.createElement("select");
    select.id = "settings-font-family";
    label.htmlFor = select.id;
    for (const family of CODE_FONT_FAMILIES) {
      const option = document.createElement("option");
      option.value = family;
      option.textContent = family || "System default";
      select.appendChild(option);
    }
    select.value = this.preferences.fontFamily;
    select.addEventListener("change", () => {
      this.preferences.fontFamily = select.value as CodeFontFamily;
      this.notify();
    });
    row.append(label, select);
    return row;
  }

  private renderShortcuts(content: HTMLElement): void {
    content.appendChild(this.sectionHeading("Keyboard shortcuts", "Select a shortcut to record a new key combination."));
    const list = document.createElement("div");
    list.className = "settings-shortcut-list";
    for (const item of COMMAND_DEFINITIONS) {
      const row = document.createElement("div");
      row.className = "settings-shortcut-row";
      const copy = document.createElement("div");
      copy.className = "settings-shortcut-copy";
      const label = document.createElement("strong");
      label.textContent = item.label;
      const description = document.createElement("small");
      description.textContent = item.description;
      copy.append(label, description);
      const capture = document.createElement("button");
      capture.type = "button";
      capture.className = `settings-shortcut-capture${this.recording === item.command ? " recording" : ""}`;
      capture.textContent = this.recording === item.command ? this.captureError ?? "Press a key…" : formatShortcut(this.preferences.shortcuts[item.command]);
      capture.title = "Click, then press the new shortcut";
      capture.addEventListener("click", () => {
        this.recording = item.command;
        this.captureError = null;
        this.render(this.backdrop!.querySelector(".settings-modal") as HTMLElement);
        (this.backdrop!.querySelector(`[data-shortcut="${item.command}"]`) as HTMLElement | null)?.focus();
      });
      capture.dataset.shortcut = item.command;
      capture.addEventListener("keydown", (event) => {
        if (this.recording !== item.command) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape") {
          this.cancelRecording();
          return;
        }
        if ((event.key === "Backspace" || event.key === "Delete") && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
          this.preferences.shortcuts[item.command] = "";
          this.recording = null;
          this.captureError = null;
          this.notify();
          this.render(this.backdrop!.querySelector(".settings-modal") as HTMLElement);
          return;
        }
        const value = shortcutForEvent(event);
        if (!value) {
          this.captureError = "Use a modifier key";
          this.render(this.backdrop!.querySelector(".settings-modal") as HTMLElement);
          (this.backdrop!.querySelector(`[data-shortcut="${item.command}"]`) as HTMLElement | null)?.focus();
          return;
        }
        const conflict = COMMAND_DEFINITIONS.find((other) => other.command !== item.command && this.preferences.shortcuts[other.command] === value);
        if (conflict) {
          this.captureError = `Used by ${conflict.label}`;
          this.render(this.backdrop!.querySelector(".settings-modal") as HTMLElement);
          (this.backdrop!.querySelector(`[data-shortcut="${item.command}"]`) as HTMLElement | null)?.focus();
          return;
        }
        this.preferences.shortcuts[item.command] = value;
        this.recording = null;
        this.captureError = null;
        this.notify();
        this.render(this.backdrop!.querySelector(".settings-modal") as HTMLElement);
      });
      row.append(copy, capture);
      list.appendChild(row);
    }
    content.appendChild(list);
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "settings-reset-shortcuts";
    reset.textContent = "Restore default shortcuts";
    reset.addEventListener("click", () => {
      this.preferences.shortcuts = { ...DEFAULT_SHORTCUTS };
      this.recording = null;
      this.captureError = null;
      this.notify();
      this.render(this.backdrop!.querySelector(".settings-modal") as HTMLElement);
    });
    content.appendChild(reset);
  }

  private sectionHeading(title: string, description: string): HTMLElement {
    const heading = document.createElement("div");
    heading.className = "settings-section-heading";
    const titleEl = document.createElement("h3");
    titleEl.textContent = title;
    const descriptionEl = document.createElement("p");
    descriptionEl.textContent = description;
    heading.append(titleEl, descriptionEl);
    return heading;
  }

  private settingGroup(label: string, body: HTMLElement): HTMLElement {
    const group = document.createElement("section");
    group.className = "settings-group";
    const labelEl = document.createElement("h4");
    labelEl.textContent = label;
    group.append(labelEl, body);
    return group;
  }
}
