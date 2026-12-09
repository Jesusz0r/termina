/* Interactive state for the Termina static landing page.
 * Compiled via Node stripTypeScriptTypes in scripts/stamp-website.ts (keep syntax erasable).
 */

interface DotCapture {
  title: string;
  desc: string;
}

interface InspectSpec {
  selector: string;
  box: string;
  details: string;
}

interface ChallengeSpec {
  svgLabel: string;
  prompt: string;
  aVerify: string;
  bVerify: string;
  aLoc: string;
  bLoc: string;
  aDeps: string;
  bDeps: string;
  aNote: string;
  bNote: string;
}

interface ShotNote {
  title: string;
  body: string;
}

interface PaletteCommand {
  label: string;
  category: string;
  run: () => void;
}

const DOT_DATA: Record<string, DotCapture> = {
  "0": {
    title: "01 · Read files",
    desc: "Agent read src/auth.ts and tests/auth.test.ts. Baseline saved before the first edit.",
  },
  "1": {
    title: "02 · First edit",
    desc: "Added SHA-256 base64url verifier check. Tests have not run yet.",
  },
  "2": {
    title: "03 · Test failed",
    desc: "tests/auth.test.ts caught a timing bug on padded verifier strings (17/18 passed).",
  },
  "3": {
    title: "04 · Tests green",
    desc: "Switched to crypto.timingSafeEqual and passed 18/18. Ready to fork and compare.",
  },
};

const INSPECT_DATA: Record<string, InspectSpec> = {
  header: {
    selector: "h2.billing-heading",
    box: "340×28px",
    details: "src/Pricing.tsx:19 · SF Pro Display 20px · color #edf1f7. Ask the agent to change spacing, copy, or styles directly.",
  },
  toggle: {
    selector: "div.cycle-switch",
    box: "260×34px",
    details: "src/Pricing.tsx:31 · border #252b36 · 6px radius. Ask the agent to change spacing, copy, or styles directly.",
  },
  cta: {
    selector: "button.checkout-cta",
    box: "184×40px",
    details: "src/Pricing.tsx:48 · background #e8a849 · 6px radius. Ask the agent to change spacing, copy, or styles directly.",
  },
};

const CHALLENGE_DATA: Record<string, ChallengeSpec> = {
  deps: {
    svgLabel: "Fewer deps",
    prompt: "Solve the same task without adding npm or cargo packages. Use built-in standard library APIs only.",
    aVerify: "pass (18/18)",
    bVerify: "pass (18/18)",
    aLoc: "3 files · +64 / -12",
    bLoc: "2 files · +38 / -10",
    aDeps: "+1 (jose)",
    bDeps: "0 (node:crypto)",
    aNote: "Baseline complete",
    bNote: "Smaller diff, no new deps",
  },
  api: {
    svgLabel: "Preserve API",
    prompt: "Keep every exported signature, error type, and payload identical. Change internals only.",
    aVerify: "pass (18/18)",
    bVerify: "pass (18/18)",
    aLoc: "5 files · +92 / -31",
    bLoc: "2 files · +41 / -14",
    aDeps: "0",
    bDeps: "0",
    aNote: "Modified public helper args",
    bNote: "Public API unchanged",
  },
  simple: {
    svgLabel: "Simpler impl",
    prompt: "Avoid extra indirection and helper layers. Keep the fix in one straightforward module.",
    aVerify: "pass (18/18)",
    bVerify: "pass (18/18)",
    aLoc: "4 files · +118 / -20",
    bLoc: "1 file · +34 / -9",
    aDeps: "0",
    bDeps: "0",
    aNote: "3 helper classes",
    bNote: "71% smaller diff",
  },
  perf: {
    svgLabel: "Perf-first",
    prompt: "Avoid extra allocations and blocking I/O on the hot path. Keep verification single-pass.",
    aVerify: "pass (18/18)",
    bVerify: "pass (18/18)",
    aLoc: "2 files · +56 / -15",
    bLoc: "2 files · +49 / -14",
    aDeps: "0",
    bDeps: "0",
    aNote: "Allocates array per check",
    bNote: "Reuses buffer, single pass",
  },
};

const SHOT_NOTES: Record<string, ShotNote[]> = {
  editor: [
    {
      title: "Command bar",
      body: "Switch projects, search files, paste a GitHub Issue or PR link with ⌘K, and see active alerts on the right.",
    },
    {
      title: "Live terminal",
      body: "Every file read, edit, and shell command renders inline, with test status pinned at the bottom.",
    },
    {
      title: "Baseline diffs",
      body: "Termina tracks edits against the start of the run so you can review changes before staging anything in Git.",
    },
  ],
  worldlines: [
    {
      title: "Two isolated clones",
      body: "Candidates A and B start from the same timeline dot using APFS Copy-on-Write clones inside macOS sandboxes.",
    },
    {
      title: "Side-by-side results",
      body: "Check changed files, line counts, new packages, and offline test runs before keeping either version.",
    },
    {
      title: "Clean merge or export",
      body: "Promote merges the winning files into your workspace, or exports a patch or PR while leaving .git alone.",
    },
  ],
};

function setText(id: string, text: string): void {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function initCockpit(): (mode: string) => void {
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>(".mode-tab"));
  const stages = Array.from(document.querySelectorAll<HTMLElement>(".cockpit-stage"));
  const attnPill = document.getElementById("cockpit-attn-pill");
  const branchEl = document.getElementById("cockpit-branch");
  let intakePending = true;

  function syncAttention(mode: string): void {
    const showPending = mode === "intake" && intakePending;
    if (attnPill) attnPill.classList.toggle("has-attn", showPending);
    setText("cockpit-attn-text", showPending ? "Attention 1" : "Attention 0");
    setText("rail-status-sub", showPending ? "1 working · 1 attention" : "1 working · 0 attention");
    if (branchEl) {
      branchEl.textContent = mode === "intake" ? "fix/issue-418-replay" : "feat/oauth-pkce";
    }
  }

  function switchMode(mode: string): void {
    for (const tab of tabs) {
      tab.setAttribute("aria-selected", String(tab.dataset.mode === mode));
    }
    for (const stage of stages) {
      stage.classList.toggle("active", stage.dataset.stage === mode);
    }
    syncAttention(mode);
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      if (tab.dataset.mode) switchMode(tab.dataset.mode);
    });
  }

  // Mode 01: Interactive Per-Hunk Accept / Revert
  const hunkState: Record<string, "accepted" | "reverted"> = { "1": "accepted", "2": "accepted" };
  function syncHunkSummary(): void {
    const accepted = Object.values(hunkState).filter((v) => v === "accepted").length;
    setText("hunk-summary-pill", `${accepted}/2 accepted`);
    setText("diff-status-badge", accepted === 0 ? "all hunks reverted" : `${accepted} hunk${accepted === 1 ? "" : "s"} active`);
    if (accepted === 2) {
      setText("commit-subject-out", "fix(auth): enforce timing-safe S256 PKCE verifier");
    } else if (accepted === 1) {
      setText(
        "commit-subject-out",
        hunkState["1"] === "accepted"
          ? "fix(auth): require S256 PKCE verifier on token exchange"
          : "fix(auth): use constant-time PKCE challenge check"
      );
    } else {
      setText("commit-subject-out", "no staged diff changes remaining");
    }
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-hunk]"))) {
    btn.addEventListener("click", () => {
      const id = btn.dataset.hunk;
      const action = btn.dataset.action;
      if (!id || (action !== "accept" && action !== "revert")) return;
      hunkState[id] = action === "accept" ? "accepted" : "reverted";
      const box = document.getElementById(`hunk-${id}`);
      if (box) {
        box.setAttribute("data-state", hunkState[id]);
        for (const sibling of Array.from(box.querySelectorAll<HTMLButtonElement>("[data-action]"))) {
          const isAccept = sibling.dataset.action === "accept";
          sibling.classList.toggle("active-accept", isAccept && hunkState[id] === "accepted");
          sibling.classList.toggle("active-revert", !isAccept && hunkState[id] === "reverted");
        }
      }
      syncHunkSummary();
    });
  }

  // Mode 02: Timeline Dots + Fork + Promote
  const dotButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-dot]"));
  for (const dotBtn of dotButtons) {
    dotBtn.addEventListener("click", () => {
      const idx = dotBtn.dataset.dot || "3";
      for (const b of dotButtons) b.setAttribute("aria-pressed", String(b === dotBtn));
      const data = DOT_DATA[idx];
      if (data) {
        setText("dot-title", data.title);
        setText("dot-desc", data.desc);
      }
    });
  }

  const cardA = document.getElementById("wl-card-a");
  const cardB = document.getElementById("wl-card-b");
  const promoteBanner = document.getElementById("promote-status-banner");

  const forkBtn = document.getElementById("demo-fork-btn");
  if (forkBtn) {
    forkBtn.addEventListener("click", () => {
      setText("demo-challenge-note", "Forked cmp-2 from the selected dot. Cloning candidates A and B with APFS Copy-on-Write.");
    });
  }

  for (const promBtn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-promote]"))) {
    promBtn.addEventListener("click", () => {
      const winner = promBtn.dataset.promote || "A";
      if (cardA) cardA.classList.toggle("winner", winner === "A");
      if (cardB) cardB.classList.toggle("winner", winner === "B");
      if (promoteBanner) {
        promoteBanner.classList.add("promoted");
        promoteBanner.innerHTML = `<span>✓ Merged Candidate ${winner} into your workspace. .git untouched.</span><span>merged</span>`;
      }
    });
  }

  // Mode 03: Localhost Visual Inspector
  const nodeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-node]"));
  for (const nodeBtn of nodeButtons) {
    nodeBtn.addEventListener("click", () => {
      const key = nodeBtn.dataset.node || "cta";
      for (const n of nodeButtons) n.setAttribute("aria-pressed", String(n === nodeBtn));
      const spec = INSPECT_DATA[key];
      if (spec) {
        setText("inspected-selector", spec.selector);
        setText("inspected-box", spec.box);
        setText("inspected-details", spec.details);
        setText("inspected-inline-tag", spec.selector);
      }
    });
  }

  // Mode 04: Remote Companion Approval
  const approveBtn = document.getElementById("companion-approve");
  const denyBtn = document.getElementById("companion-deny");
  const permLine = document.getElementById("intake-perm-line");
  const reqText = document.getElementById("companion-req-text");

  if (approveBtn) {
    approveBtn.addEventListener("click", () => {
      intakePending = false;
      setText("intake-run-state", "running · suite passed");
      setText("intake-perm-state", "approved via companion");
      if (permLine) permLine.classList.remove("amber");
      if (reqText) {
        reqText.innerHTML = "Approved from your phone.<br><span style=\"color:var(--green)\">✓ pnpm test:integration running</span>";
      }
      syncAttention("intake");
    });
  }
  if (denyBtn) {
    denyBtn.addEventListener("click", () => {
      intakePending = false;
      setText("intake-run-state", "stopped by operator");
      setText("intake-perm-state", "denied");
      if (reqText) {
        reqText.innerHTML = "Denied from Remote Companion.<br><span style=\"color:var(--red)\">Command cancelled safely</span>";
      }
      syncAttention("intake");
    });
  }

  return switchMode;
}

function initScreenshotSwitcher(): void {
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-shot]"));
  const imgs = Array.from(document.querySelectorAll<HTMLImageElement>("[data-shot-img]"));
  const readout = document.getElementById("studio-readout-editor");

  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const shot = tab.dataset.shot || "editor";
      for (const t of tabs) t.setAttribute("aria-selected", String(t === tab));
      for (const img of imgs) img.classList.toggle("active", img.dataset.shotImg === shot);
      const notes = SHOT_NOTES[shot];
      if (readout && notes) {
        readout.innerHTML = notes
          .map((n) => `<div class="studio-note"><div class="k">${n.title}</div><p>${n.body}</p></div>`)
          .join("");
      }
    });
  }
}

function initChallengeLab(): void {
  const pills = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-challenge]"));
  for (const pill of pills) {
    pill.addEventListener("click", () => {
      const key = pill.dataset.challenge || "deps";
      for (const p of pills) p.setAttribute("aria-pressed", String(p === pill));
      const spec = CHALLENGE_DATA[key];
      if (!spec) return;
      setText("svg-challenge-label", spec.svgLabel);
      setText("challenge-prompt-text", spec.prompt);
      setText("ev-a-verify", spec.aVerify);
      setText("ev-b-verify", spec.bVerify);
      setText("ev-a-loc", spec.aLoc);
      setText("ev-b-loc", spec.bLoc);
      setText("ev-a-deps", spec.aDeps);
      setText("ev-b-deps", spec.bDeps);
      setText("ev-a-note", spec.aNote);
      setText("ev-b-note", spec.bNote);
    });
  }
}

function copyText(text: string): Promise<void> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    return navigator.clipboard.writeText(text);
  }
  return Promise.resolve();
}

function initInstallConsole(): void {
  const ua = `${navigator.platform || ""} ${navigator.userAgent || ""}`.toLowerCase();
  const isLinux = ua.includes("linux");
  const macCard = document.getElementById("dl-mac");
  const linuxCard = document.getElementById("dl-linux");
  if (isLinux) {
    if (linuxCard) linuxCard.classList.add("recommended");
    setText("dl-linux-badge", "Recommended · Download");
  } else {
    if (macCard) macCard.classList.add("recommended");
    setText("dl-mac-badge", "Recommended · Download");
  }

  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-install]"));
  const panes = Array.from(document.querySelectorAll<HTMLElement>("[data-install-pane]"));
  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const key = tab.dataset.install || "cli";
      for (const t of tabs) {
        const active = t === tab;
        t.classList.toggle("active", active);
        t.setAttribute("aria-selected", String(active));
      }
      for (const pane of panes) {
        pane.classList.toggle("active", pane.dataset.installPane === key);
      }
    });
  }

  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>("[data-copy]"))) {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.copy;
      const src = targetId ? document.getElementById(targetId) : null;
      if (!src) return;
      void copyText(src.textContent || "").finally(() => {
        const prev = btn.textContent || "Copy";
        btn.textContent = "Copied ✓";
        window.setTimeout(() => {
          btn.textContent = prev;
        }, 1600);
      });
    });
  }
}

function initCommandPalette(switchCockpitMode: (mode: string) => void): void {
  const backdrop = document.getElementById("cmd-palette");
  const input = document.getElementById("cmd-palette-input") as HTMLInputElement | null;
  const list = document.getElementById("cmd-palette-list");
  if (!backdrop || !input || !list) return;

  const commands: PaletteCommand[] = [
    { label: "Mode 01: TUI + Hunk Diff", category: "Workspace", run: () => { switchCockpitMode("diff"); document.getElementById("cockpit")?.scrollIntoView(); } },
    { label: "Mode 02: Timeline + Worldlines", category: "Workspace", run: () => { switchCockpitMode("worldlines"); document.getElementById("cockpit")?.scrollIntoView(); } },
    { label: "Mode 03: Localhost Inspector", category: "Workspace", run: () => { switchCockpitMode("inspector"); document.getElementById("cockpit")?.scrollIntoView(); } },
    { label: "Mode 04: GitHub Intake + Companion", category: "Workspace", run: () => { switchCockpitMode("intake"); document.getElementById("cockpit")?.scrollIntoView(); } },
    { label: "Jump to desktop app screenshots", category: "Section", run: () => { document.getElementById("screenshots")?.scrollIntoView(); } },
    { label: "Jump to Worldlines", category: "Section", run: () => { document.getElementById("worldlines")?.scrollIntoView(); } },
    { label: "Jump to features", category: "Section", run: () => { document.getElementById("capabilities")?.scrollIntoView(); } },
    { label: "Jump to safety", category: "Section", run: () => { document.getElementById("safety")?.scrollIntoView(); } },
    { label: "Jump to download", category: "Section", run: () => { document.getElementById("install")?.scrollIntoView(); } },
    { label: "Copy CLI commands", category: "Action", run: () => { void copyText("termina open .\ntermina preview http://localhost:5173\ntermina verify\ntermina attention"); } },
    { label: "Open User Guide", category: "Docs", run: () => { window.location.href = "guide.html"; } },
  ];

  let filtered = commands.slice();
  let selectedIdx = 0;

  function close(): void {
    backdrop!.classList.remove("open");
    backdrop!.setAttribute("aria-hidden", "true");
  }

  function render(): void {
    const q = input!.value.trim().toLowerCase();
    filtered = commands.filter((c) => c.label.toLowerCase().includes(q) || c.category.toLowerCase().includes(q));
    if (selectedIdx >= filtered.length) selectedIdx = 0;
    list!.innerHTML = "";
    filtered.forEach((cmd, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `cmd-item${idx === selectedIdx ? " selected" : ""}`;
      btn.innerHTML = `<span>${cmd.label}</span><span class="cmd-item-cat">${cmd.category}</span>`;
      btn.addEventListener("click", () => {
        close();
        cmd.run();
      });
      list!.appendChild(btn);
    });
  }

  function open(): void {
    backdrop!.classList.add("open");
    backdrop!.setAttribute("aria-hidden", "false");
    input!.value = "";
    selectedIdx = 0;
    render();
    input!.focus();
  }

  document.getElementById("open-palette-nav")?.addEventListener("click", open);
  document.getElementById("open-palette-cockpit")?.addEventListener("click", open);

  backdrop.addEventListener("click", (ev) => {
    if (ev.target === backdrop) close();
  });

  input.addEventListener("input", () => {
    selectedIdx = 0;
    render();
  });

  input.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown" && filtered.length > 0) {
      ev.preventDefault();
      selectedIdx = (selectedIdx + 1) % filtered.length;
      render();
    } else if (ev.key === "ArrowUp" && filtered.length > 0) {
      ev.preventDefault();
      selectedIdx = (selectedIdx - 1 + filtered.length) % filtered.length;
      render();
    } else if (ev.key === "Enter" && filtered[selectedIdx]) {
      ev.preventDefault();
      const chosen = filtered[selectedIdx];
      close();
      chosen.run();
    } else if (ev.key === "Escape") {
      close();
    }
  });

  document.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      if (backdrop.classList.contains("open")) close();
      else open();
    } else if (ev.key === "Escape" && backdrop.classList.contains("open")) {
      close();
    }
  });
}

document.addEventListener("DOMContentLoaded", () => {
  const switchMode = initCockpit();
  initScreenshotSwitcher();
  initChallengeLab();
  initInstallConsole();
  initCommandPalette(switchMode);
});
