import {
  CODE_FONT_FAMILIES,
  COMMAND_DEFINITIONS,
  DEFAULT_SHORTCUTS,
  defaultAppPreferences,
  type AppPreferences,
  type CodeFontFamily,
  type CompanionBindMode,
  type CompanionStatus,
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
  { id: "dark", label: "Mineral Amber", description: "Obsidian workspace with an amber signal" },
  { id: "atom", label: "Mineral Cobalt", description: "Deep blue-black with a cobalt signal" },
  { id: "light", label: "Paper Precision", description: "A bright, low-glare workspace" },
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
  private companionStatus: CompanionStatus | null = null;
  private companionNotice: string | null = null;
  private companionStatusEl: HTMLElement | null = null;
  private companionToken = 0;
  private companionTimer: ReturnType<typeof setTimeout> | null = null;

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
    this.companionNotice = null;
    if (!this.unavailable) {
      this.callbacks.onOpen();
      this.refreshCompanionStatus(0);
    }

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
    this.companionStatusEl = null;
    this.companionToken++;
    if (this.companionTimer) {
      clearTimeout(this.companionTimer);
      this.companionTimer = null;
    }
    // An unread session must not persist the constructor defaults as a patch.
    if (!unavailable) this.callbacks.onClose(current);
  }

  /** Apply a successful re-fetch. Unlocks the form if the modal is open. */
  setLoaded(preferences: AppPreferences): void {
    this.unavailable = false;
    this.preferences = normalizeAppPreferences(preferences);
    if (!this.backdrop) return;
    this.callbacks.onOpen();
    this.refreshCompanionStatus(0);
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
    this.companionStatusEl = null;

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
      this.companionNotice = null;
      this.refreshCompanionStatus(150);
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
    content.appendChild(this.settingGroup("Editor", this.checkList(
      this.checkRow(
        "autoOpenAgentFiles",
        "Open files the agent edits",
        "Automatically open a file in the editor when an agent starts editing it. Opens as a preview tab — edit, double-click, or Keep Open to pin it.",
      ),
    )));
    content.appendChild(this.settingGroup("Notifications", this.checkList(
      this.checkRow(
        "notifyOnBlocked",
        "Agent needs attention",
        "Notify when an agent becomes blocked: waiting for approval, stalled, looping on a failing tool, waiting for the workspace, or exited mid-run.",
      ),
      this.checkRow(
        "notifyOnVerify",
        "Verify finishes",
        "Notify when a test run ends with pass, fail, or timeout.",
      ),
      this.checkRow(
        "notifyOnTaskDone",
        "Dispatched task finishes",
        "Notify when a Plan Board task dispatched to a worker completes or fails.",
      ),
      this.checkRow(
        "notifyOnlyWhenUnfocused",
        "Only when Termina is not focused",
        "Skip notifications while the Termina window is in front.",
      ),
    )));
    content.appendChild(this.settingGroup("Remote Companion", this.renderCompanionSection()));
  }

  private renderCompanionSection(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "settings-companion";

    const list = this.checkList(
      this.checkRow(
        "companionEnabled",
        "Enable Remote Companion",
        "Start an opt-in local web companion for monitoring status, resolving approvals, sending prompts, and running Verify from another device.",
        () => {
          this.companionNotice = null;
          this.refreshCompanionStatus(150);
        },
      ),
    );
    wrap.appendChild(list);

    const bindRow = document.createElement("div");
    bindRow.className = "settings-inline-control settings-companion-row";
    const bindLabel = document.createElement("label");
    bindLabel.htmlFor = "settings-companion-bind";
    bindLabel.textContent = "Bind interface";
    const bindSelect = document.createElement("select");
    bindSelect.id = "settings-companion-bind";
    for (const opt of [
      { value: "loopback", label: "Loopback only (127.0.0.1)" },
      { value: "tailscale", label: "Tailscale IPv4 (fallback 127.0.0.1)" },
    ] as const) {
      const option = document.createElement("option");
      option.value = opt.value;
      option.textContent = opt.label;
      option.selected = this.preferences.companionBindMode === opt.value;
      bindSelect.appendChild(option);
    }
    bindSelect.addEventListener("change", () => {
      this.preferences.companionBindMode = bindSelect.value === "tailscale" ? "tailscale" : "loopback" as CompanionBindMode;
      this.companionNotice = null;
      this.notify();
      this.refreshCompanionStatus(150);
    });
    bindRow.append(bindLabel, bindSelect);
    wrap.appendChild(bindRow);

    const portRow = document.createElement("div");
    portRow.className = "settings-inline-control settings-companion-row";
    const portLabel = document.createElement("label");
    portLabel.htmlFor = "settings-companion-port";
    portLabel.textContent = "Port (0 = auto)";
    const portInput = document.createElement("input");
    portInput.id = "settings-companion-port";
    portInput.type = "number";
    portInput.min = "0";
    portInput.max = "65535";
    portInput.step = "1";
    portInput.value = String(this.preferences.companionPort);
    portInput.addEventListener("change", () => {
      const parsed = Number.parseInt(portInput.value, 10);
      const normalized = normalizeAppPreferences({
        ...this.preferences,
        companionPort: Number.isFinite(parsed) ? parsed : 0,
      }).companionPort;
      this.preferences.companionPort = normalized;
      portInput.value = String(normalized);
      this.companionNotice = null;
      this.notify();
      this.refreshCompanionStatus(150);
    });
    portRow.append(portLabel, portInput);
    wrap.appendChild(portRow);

    const statusBox = document.createElement("div");
    statusBox.className = "settings-companion-status";
    statusBox.setAttribute("role", "status");
    this.companionStatusEl = statusBox;
    wrap.appendChild(statusBox);
    this.updateCompanionStatusDom();

    const actions = document.createElement("div");
    actions.className = "settings-companion-actions";

    const pairBtn = document.createElement("button");
    pairBtn.type = "button";
    pairBtn.className = "settings-companion-btn";
    pairBtn.textContent = "Start pairing (2 min)";
    pairBtn.addEventListener("click", () => {
      const api = typeof window !== "undefined" ? window.termina : undefined;
      if (!api?.companionStartPairing) return;
      void api.companionStartPairing().then((res) => {
        if (!this.backdrop) return;
        if (!res.ok) {
          this.companionNotice = res.error;
          this.updateCompanionStatusDom();
          return;
        }
        this.companionNotice = null;
        this.refreshCompanionStatus(0);
      }).catch((err: unknown) => {
        this.companionNotice = err instanceof Error ? err.message : "Could not start pairing.";
        this.updateCompanionStatusDom();
      });
    });

    const revokeBtn = document.createElement("button");
    revokeBtn.type = "button";
    revokeBtn.className = "settings-companion-btn";
    revokeBtn.textContent = "Revoke all remote devices";
    revokeBtn.addEventListener("click", () => {
      const api = typeof window !== "undefined" ? window.termina : undefined;
      if (!api?.companionRevokeAll) return;
      void api.companionRevokeAll().then((res) => {
        if (!this.backdrop) return;
        this.companionNotice = `Revoked ${res.revoked} active session${res.revoked === 1 ? "" : "s"}.`;
        this.refreshCompanionStatus(0);
      }).catch((err: unknown) => {
        this.companionNotice = err instanceof Error ? err.message : "Could not revoke remote sessions.";
        this.updateCompanionStatusDom();
      });
    });

    actions.append(pairBtn, revokeBtn);
    wrap.appendChild(actions);
    return wrap;
  }

  private refreshCompanionStatus(delayMs: number): void {
    const token = ++this.companionToken;
    if (this.companionTimer) {
      clearTimeout(this.companionTimer);
      this.companionTimer = null;
    }
    const fetchStatus = (): void => {
      const api = typeof window !== "undefined" ? window.termina : undefined;
      if (!api?.companionStatus || !this.backdrop) return;
      void api.companionStatus().then((status) => {
        if (token !== this.companionToken || !this.backdrop) return;
        this.companionStatus = status;
        this.updateCompanionStatusDom();
      }).catch(() => undefined);
    };
    if (delayMs <= 0) fetchStatus();
    else this.companionTimer = setTimeout(fetchStatus, delayMs);
  }

  private updateCompanionStatusDom(): void {
    const el = this.companionStatusEl;
    if (!el) return;
    el.replaceChildren();
    const status = this.companionStatus;

    const line = document.createElement("div");
    line.className = "settings-companion-status-line";
    if (!this.preferences.companionEnabled) {
      line.textContent = "Status: Disabled (opt-in; off by default).";
    } else if (!status) {
      line.textContent = "Status: Checking server status...";
    } else if (!status.running) {
      line.textContent = "Status: Not running.";
    } else {
      line.textContent = `Listening at ${status.url ?? ""} · ${status.activeSessions} active device${status.activeSessions === 1 ? "" : "s"}`;
    }
    el.appendChild(line);

    if (status?.note) {
      const note = document.createElement("div");
      note.className = "settings-companion-note";
      note.textContent = status.note;
      el.appendChild(note);
    }

    if (status?.activePairing && status.activePairing.expiresAt > Date.now()) {
      const pairing = document.createElement("div");
      pairing.className = "settings-companion-pairing";
      const code = document.createElement("strong");
      code.textContent = `Pairing code: ${status.activePairing.code}`;
      const detail = document.createElement("span");
      const remainingSec = Math.max(1, Math.ceil((status.activePairing.expiresAt - Date.now()) / 1000));
      detail.textContent = `Open ${status.activePairing.url} and enter this single-use code (expires in ~${remainingSec}s).`;
      pairing.append(code, detail);
      el.appendChild(pairing);
    }

    if (this.companionNotice) {
      const notice = document.createElement("div");
      notice.className = "settings-companion-note";
      notice.textContent = this.companionNotice;
      el.appendChild(notice);
    }
  }

  private checkList(...rows: HTMLElement[]): HTMLElement {
    const list = document.createElement("div");
    list.className = "settings-check-list";
    list.append(...rows);
    return list;
  }

  private checkRow(key: BooleanPreferenceKey, title: string, description: string, onAfterChange?: () => void): HTMLElement {
    const row = document.createElement("label");
    row.className = "settings-check-row";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.preferences[key];
    box.addEventListener("change", () => {
      this.preferences[key] = box.checked;
      this.notify();
      onAfterChange?.();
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

    content.appendChild(this.settingGroup("Editor", this.checkList(
      this.checkRow(
        "wordWrap",
        "Word wrap",
        "Wrap long lines in the editor and review.",
      ),
      this.checkRow(
        "minimap",
        "Show minimap",
        "Keep the code map visible in the editor.",
      ),
    )));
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
