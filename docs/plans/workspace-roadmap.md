# Workspace roadmap

> **Status:** proposed design — audited against the v0.1.74 codebase. Not yet implemented.

This document specifies six workspace capabilities for Termina, grounded in the canonical owners, security boundaries, and single-owner invariants of `AGENTS.md`:
- Main process (`electron/main.ts`) owns orchestration and IPC; the renderer (`src/`) communicates only through `window.termina` (`electron/preload.ts`).
- `core/` (`termina-core`, `git2`) owns all Git and snapshot operations; application TypeScript never spawns the `git` CLI (`scripts/no-git-cli.sh`).
- Terminals stay the source of truth; sidecars, write leases, and the `core/` protocol are never exposed in UI or public CLI surfaces.

## Phased delivery order

| Phase | Features | Rationale | Technical risk |
| :--- | :--- | :--- | :--- |
| **Phase 1** | **6A** Native Attention Notifications · **2** Worldlines APFS CoW Dependency Reuse · **3** Per-Hunk Change Review & Diff-Driven Commit Messages | Reuses existing owners (`electron/agent-activity.ts`, `core/src/copy.rs`, `electron/review-revert.ts`, `agent-core/main.ts` `completeText`) and eliminates daily latency and review friction first. | Low–Medium |
| **Phase 2** | **1** Live Web Preview & Visual Inspector · **5** Termina CLI Subcommands | `termina preview <url>` in Feature 5 plugs directly into Feature 1 once `electron/web-preview.ts` exists. | Medium–High |
| **Phase 3** | **4** Direct GitHub Issues / PRs Intake · **6B** Lightweight Remote Companion | Introduces external network/pairing boundaries and builds on Feature 6A transitions and the Plan Board. | Medium–High |

## Locked decisions

1. **Live Web Preview triggers (Feature 1):** Preview tabs open only on explicit user demand (UI button, shortcut, `termina preview <url>`, or Cmd/Ctrl-clicking a `localhost` link in a terminal via `src/terminal-links.ts` and a new `onOpenWeb` seam on `src/pty-view.ts`). Never auto-open tabs by scanning PTY output.
2. **Worldlines CoW `target/` scope (Feature 2):** Include Rust `target/` (and 1–2 level monorepo `node_modules`) in dependency reuse **only** when APFS `clonefileat` is available and the directory is verified `.gitignore`d via `core/`. The non-CoW byte-copy fallback stays strictly on `RUNTIME_ALLOWLIST` (`node_modules`, `.venv`, `venv`).
3. **Commit message model selection (Feature 3):** Draft commit messages using the authenticated provider's fast summary model (`DEFAULT_MODELS[provider].summary` in `agent-core/auth/resolve.ts`, wired through a minimal headless `--complete` mode in `agent-core/main.ts`), falling back to the active route when no summary model applies. `electron/` never makes direct LLM HTTP calls or imports `agent-core/auth*`.
4. **Remote Companion network posture (Feature 6B):** 100% opt-in (`companionEnabled: false` by default), zero cloud relay, bound to `127.0.0.1` by default (compatible with `tailscale serve`) with optional local Tailscale interface binding (`100.64.0.0/10`), and in-memory revocable sessions in v1.

---

## 1. Live Web Preview & Visual Inspector

### Goal & UX

Add a **Web Preview** tab in the right pane alongside Monaco and `ImagePreview` (`src/editor.ts`, `src/image-preview.ts`) for live `localhost` previews. Users can inspect an element in the page and stage a visual prompt draft for the active terminal containing:
- A cropped PNG screenshot of the selected element/viewport.
- Minimal CSS selector, tag/visible text snippet, and bounding dimensions.
- Sanitized path+query URL and recent console/network (`>= 400`) errors.

Per `docs/plans/computer-use.md`, this tab is strictly **human-operated** and never alters the separate headless `browser` tool in `agent-core`.

### Canonical owners & files

- **New main owner:** `electron/web-preview.ts` — owns `WebContentsView` lifecycle, isolated session partition, bounded circular console/network error buffer, inspector overlay state, and PNG capture.
- **Orchestration & bridge:** `electron/main.ts`, `electron/preload.ts`, `shared/types.ts`.
- **Renderer tab & controls:**
  - Extend `OpenTab` in `src/editor.ts` with a third variant `WebPreviewTab` (`key` formatted as `preview:<id>`), skipping `canonicalizePath()`, `.tab-mine`, and filesystem context menu actions (*Copy Path*, *Copy Relative Path*). Unlike `MediaTab`, switching away from a `WebPreviewTab` hides the native view instead of destroying it.
  - Add `src/web-preview.ts` for toolbar controls (URL bar, reload, desktop/mobile viewport presets, *Inspect* toggle) and a host container tracked via `ResizeObserver` to compute bounds (scaled by `webContents.getZoomFactor()`).
  - Add an `onOpenWeb` callback to `PtyView` (`src/pty-view.ts`) and extend `shared/terminal-link.ts` (`HOST_PORT`) / `src/terminal-links.ts` to match `0.0.0.0:<port>` and `[::1]:<port>` so Cmd/Ctrl-clicking local dev URLs opens in Web Preview.

### IPC & inspector messaging contracts (`area:action`)

- Renderer -> Main (`window.termina`):
  - `preview:open` `(owner: ProjectWorkspaceRef, url: string) -> { ok: true; previewId: string; url: string } | { ok: false; error: string }`
  - `preview:set-bounds` `(previewId: string, bounds: { x: number; y: number; width: number; height: number; visible: boolean }) -> void` (multiplied in main/renderer with `getZoomFactor()`)
  - `preview:navigate` `(previewId: string, url: string)` / `preview:reload` `(previewId: string)` / `preview:close` `(previewId: string)`
  - `preview:set-inspect` `(previewId: string, enabled: boolean)`
  - `preview:send-selection` `(previewId: string, terminalId: string, note?: string) -> { ok: boolean; attachedImage: boolean; error?: string }`
- Main -> Renderer push events:
  - `preview:state` (`previewId`, `url`, `title`, `loading`, `errorCount`)
  - `preview:picked` (element summary staged for confirmation before terminal delivery)

**Test-constraint preservation (`tests/unit/electron/ipc-project-flow.test.ts` & `tests/unit/electron/renderer-sandbox.test.ts`):**
- `ipc-project-flow.test.ts` asserts a single `electronIpcMain.handle(` in `electron/main.ts`, and `handleIpc()` rejects any `event.sender !== win.webContents`. Therefore, the preview `WebContentsView` **must not** call main `ipcMain.handle` handlers.
- `electron/web-preview.ts` communicates with the preview `WebContentsView` via `MessagePortMain` or `ipcMain.on` gated strictly on `event.sender.id === view.webContents.id`, or via isolated-world `webContents.executeJavaScript()`. If an inspector preload script is used, register it as a separate CJS entry in `scripts/bundle-defs.ts` and `scripts/build.ts` (never adding Node builtins to `electron/preload.ts`, and keeping `sandbox: true` everywhere).

### Security, isolation & occlusion invariants

- **BrowserWindow compatibility:** Main remains `BrowserWindow` (`electron/main.ts`); attach `WebContentsView` to `win.contentView` (Electron `^37.2.0`). Do not refactor `this.win` to `BaseWindow`.
- **Isolated ephemeral session:** Use `session.fromPartition("termina-preview:" + projectId)` (in-memory, non-persistent). Register deny-all `setPermissionRequestHandler` / `setPermissionCheckHandler` and `setWindowOpenHandler` on that partition so preview pages never inherit default-session clipboard permissions (`electron/window-chrome.ts`) or `termina-media:` workspace file access (`electron/main.ts`).
- **Iframe prohibition:** Do not embed `http://localhost` inside an `<iframe>` in `src/index.html`; `renderer-sandbox.test.ts` and `will-frame-navigate` enforce `frame-src termina-media:`.
- **Origin & navigation allowlist:** Restrict preview navigation (`will-navigate`, `will-frame-navigate`, redirects) to `http(s)://localhost:*`, `http(s)://127.0.0.1:*`, `http(s)://[::1]:*`, and `http(s)://*.localhost:*`. Block `file:` and `termina-media:`.
- **Native overlay occlusion coordinator (`suspendPreview(reason)`):** Because a native `WebContentsView` composites above all HTML DOM and steals pointer events, implement a central suspension counter wired to:
  1. `#modal-root` via `MutationObserver` (covering Confirm/Unsaved modals in `src/components/modals.ts`, Quick Open / Command Palette in `src/quick-open.ts`, Session Search in `src/session-search.ts`, Settings in `src/settings.ts`, and `#splash` in `src/index.html`).
  2. `ReviewView.onShown` / `onHidden` (`src/review.ts`, since `#right-pane.review-open` hides `.project-editor` via CSS `display: none` alone).
  3. Floating popups/menus/toasts: `.context-menu` (`src/components/context-menu.ts`), `.terminal-menu` (`src/main/terminal-menu.ts`), `.terminal-find` (`src/main/terminal-find.ts`), `.tab-grabbed` (`src/main/tab-reorder.ts`), and `.toast-container` (`src/components/modals.ts`).
  4. Layout transitions and pointer drags: `setActiveProject` (`src/main.ts`), collapse/minimize/fullscreen and divider drags in `src/main/layout.ts` (preventing frozen `mousemove` drags over the native view).
  While suspended, hide the `WebContentsView` (`setVisible(false)`). Keep at most one visible `WebContentsView` and dispose (`webContents.close()`) on tab/project close.
- **Prompt-injection boundary & safe draft delivery to terminal:**
  - Wrap DOM selector, innerText snippet (`<= 240` chars), and error tail (`<= 10` items, `<= 512` bytes each, no `innerHTML`, cookies, or `Authorization` headers) inside `[Web Preview selection — untrusted page data]` with ANSI/control characters stripped and no leading `/` or `!`.
  - **Core `agent` tab (`inst.type === "agent"`):** Gate delivery on `!inst.busy`, non-blocked (especially not active `loginCodeResolve` or `ApprovalPicker`), `sessionFile !== null` (`agent-core/main/prompt-images.ts` rejects non-persistent sessions), and pending images `< MAX_PENDING_IMAGES` (`RUN_IMAGE_CAP = 4` in `agent-core/host/image-queue.ts`). Attach PNG via `appendPendingImages()`, then write the sanitized text wrapped in bracketed paste (`\x1b[200~...\x1b[201~`) plus standalone `\x1b[201~` so `AgentTui` refreshes the `N img` indicator without auto-submitting `\r` (preventing queued steering messages from stealing pending images or concatenating over an active draft).
  - **External CLI tab (`externalCli` set on `inst.type === "shell"`):** Write PNG to a private temp file (`tmpdir`) and bracketed-paste its path + selector text (external CLIs do not read `appendPendingImages`).
  - **Plain shell tab:** Disable visual send with a clear status message.

### Verification

- Unit tests (`tests/unit/electron/web-preview.test.ts`): URL/scheme/origin allowlist enforcement, partition permission denial, DOM/console sanitization and byte caps, suspension counter transitions, zoom-scaled bounds calculation.
- E2E Playwright spec against a local ephemeral HTTP server: open preview tab, toggle *Inspect*, click an element, assert modal/review occlusion hides the view, assert PNG queued in `appendPendingImages` and sanitized selector draft reaches the agent TUI.

---

## 2. Worldlines APFS CoW Dependency Reuse

### Problem & current audit findings

Today `buildTemplateFromState()` and `cloneCandidates()` (`electron/worldlines/manager.ts`) pre-create empty directories and copy `RUNTIME_ALLOWLIST = ["node_modules", ".venv", "venv"]` (`electron/worldlines/limits.ts`) via `"promotion-bound-copy-tree"` (`core/src/promotion_files/bound_copy.rs`), which calls `promotion_mkdir_at` and file-by-file `read`/`write` + `sync_all()` on every file and directory (`core/src/copy.rs`). Meanwhile, `platformHasCopyOnWrite()` exists in `electron/worldline-git/platform.ts` but has zero callers.

Five concrete codebase constraints must be handled for APFS CoW reuse to work safely:
1. **`clonefileat` `EEXIST`:** `clonefileat` fails with `EEXIST` if the destination name already exists, whereas `promotion-bound-copy-tree` requires pre-created empty destination directories.
2. **Stale-removal deletes `target/` and nested `node_modules`:** `op_apply_state` (`core/src/capture/ops_apply.rs` -> `core/src/capture/materialize.rs`) only skips `current_relative.is_empty() && preserve.contains(&name)`. Therefore `applySettledToA` and `challengeFromCandidate` in `electron/worldlines/manager.ts` delete `target/` and nested `packages/*/node_modules`. `ignoredWrites` (`manager.ts`) also filters only top-level `RUNTIME_ALLOWLIST`.
3. **Logical-byte and entry caps reject clones and break teardown:**
   - `measurePromotionTreeBytes()` (`electron/worldlines/promotion-journal.ts`) sums logical `lstat.size` with `MAX_TEMPLATE_BYTES = 2 GiB`, `MAX_CANDIDATE_BYTES = 1 GiB`, and `MAX_PROMOTION_SCAN_ENTRIES = 250_000`.
   - `boundPromotionRemoveTree` (`core/src/promotion_remove/remove_tree.rs`, `cleanup.rs`) walks `cmp.dir` (`template/` + `A/` + `B/` = 3 copies) twice and enforces `PROMOTION_QUARANTINE_MAX_ENTRIES = 250_000` and `PROMOTION_QUARANTINE_MAX_BYTES = 8 GiB` logical bytes across all quarantine containers. Unhandled, the first discard of a large project fails closed and leaves `cmp.dir` stranded.
   - `uncertain-comparison.ts` enforces `MAX_UNCERTAIN_COMPARISON_BYTES = 4 GiB` and `250_000` entries.
4. **Unignored `target/` breaks capture & promote:** If `target/` is not in `.gitignore`, `op_template` materializes it (colliding with runtime cloning), or `enumerate_domain` (`core/src/capture/ops_capture.rs`) trips `BUDGET_MAX_PATHS = 100_000` / `BUDGET_MAX_NEW_BLOB_BYTES = 256 MiB`, or `promote` copies build artifacts into `primaryRoot`.
5. **Special files:** FIFOs/sockets inside a cloned tree cause `validate_promotion_cleanup_tree` (`cleanup.rs`) to fail closed during quarantine cleanup.

### Design & canonical changes

1. **New native `core/` op `"promotion-bound-clone-tree"` (`core/src/main.rs`, `core/src/copy.rs`, `electron/worldline-git/bound-promotion.ts`):**
   - Takes `(sourceRoot, sourceIdentity, sourceCapability?, sourceComponents, destinationRoot, destinationIdentity, destinationCapability?, destinationComponents)` where the destination leaf **must not exist** (`requireMissing`).
   - Validates `source` is a regular directory (`!is_symlink`, `O_NOFOLLOW`), verifies parent descriptor identities, and on macOS calls `libc::clonefileat(src_parent_fd, src_cstr, dst_parent_fd, dst_cstr, CLONE_NOFOLLOW)`.
   - Opens the cloned destination with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` and returns `{ dev, ino, capability, mode: "clonefile" }`.
   - **Clean fallback:** If `clonefileat` returns `EXDEV`, `ENOTSUP`, or `EPERM` (cross-volume or non-APFS), falls back to creating the bound destination directory and running `promotion_copy_tree_contents` with `durability: "ephemeral"` (skips per-file `sync_all()` for disposable template/candidate copies, while preserving `durability: "strict"` with full `fsync`s for primary-tree promotions). Rejects or excludes FIFOs/sockets if fallback-copying.
2. **Verified-ignored dependency discovery & `apply-state` preservation:**
   - Top-level `RUNTIME_ALLOWLIST` (`node_modules`, `.venv`, `venv`) continues on all filesystems.
   - When `clonefile` succeeds (CoW path), also discover top-level `target/` and 1–2 level monorepo `*/node_modules` and `*/*/node_modules` **only if verified `.gitignore`d** via `core/` (`git_ignore_check` / `ls-ignored` in `core/src/repo.rs`).
   - Extend `apply-state` (`core/src/capture/ops_apply.rs`, `core/src/capture/materialize.rs`) with `preserveRelPaths?: string[]` alongside `preserveTopLevel`, retaining ancestor directories in `desired_directories()` so `applySettledToA` and `challengeFromCandidate` never delete `target/` or nested `node_modules`.
   - Record cloned relative paths (`clonedRuntimePaths: string[]`) in the comparison manifest (`electron/worldlines/comparison-manifest.ts`) and share them with `ignoredWrites` in `electron/worldlines/manager.ts` and watcher ignore filters (guarding `op_capture_incremental`).
3. **Logical-byte budget & quarantine teardown fix:**
   - Exclude `clonedRuntimePaths` from `MAX_CANDIDATE_BYTES` (`1 GiB`) / `MAX_TEMPLATE_BYTES` (`2 GiB`) code-tree size admission when `mode === "clonefile"` (keep an explicit disk-free check via `freeDiskBytes()`).
   - During clean comparison teardown/discard (`removeOwnedDir` in `electron/worldlines/manager.ts`), unlink verified `clonedRuntimePaths` inside `template/`, `A/`, and `B/` before invoking `boundPromotionRemoveTree` into `.termina-promotion-quarantine-*`. Code edits remain fully governed by the quarantine integrity boundary without tripping the `250_000` entry cap on dependency caches.
   - Document in `docs/reference/WORLDLINES.md` that out-of-tree absolute symlinks (e.g., `npm link` into `HOME` or `primaryRoot`) still fail with `EPERM` inside `electron/sandbox.ts`, preserving isolation.

### Verification

- `cargo test --manifest-path core/Cargo.toml`: `clonefileat` on APFS, CoW write isolation (modifying clone leaves source untouched), `CLONE_NOFOLLOW` symlink guard, `EEXIST` on pre-existing target, `EXDEV`/`ENOTSUP` fallback, `apply-state` `preserveRelPaths`.
- Native spike + unit tests (`tests/unit/electron/`): verify `forkRun` + `challengeFromCandidate` + `discard` succeed on a fixture with >50k dependency files and a gitignored `target/`, and verify non-ignored `target/` is not CoW-cloned as runtime.

---

## 3. Per-Hunk Change Review & Diff-Driven Commit Messages

### Problem & current audit findings

- `ReviewView` (`src/review.ts`) + `ReadOnlyReviewDiff` (`src/review-diff.ts`) only support whole-file *Revert* and renderer-only *Accept* (`pane.accepted`).
- `revertReviewFile` (`electron/main.ts`) delegates to `revertReviewedFile` (`electron/review-revert.ts`), preserving write leases and `.git` immutability.
- Four codebase hazards must be addressed:
  1. `revertReviewFile` reads `store.readBlob(anchor, rel)` whenever `inst.baselineStates.get(p)` is present, ignoring edits to `inst.baselines.get(p)`. Even if cleared, `recordModified` (`electron/main.ts`) re-attaches `inst.currentRun.startStateId` whenever `!inst.baselineStates.has(p)`.
  2. Writing a partial hunk revert changes disk bytes, invalidating `inst.reviewStates.get(p)` (`assertPromotionState`), causing a second revert to fail.
  3. `shared/line-diff.ts` (bounded fast paint-line matcher) and `electron/worldlines/export.ts` (`unifiedFileDiff` with `MAX_EXPORT_FILE_LINES = 2000`) solve different problems and must **not** be merged.
  4. In Monaco `0.56.0` (`package.json`), adding `ViewZones` only to `getModifiedEditor()` in `renderSideBySide: true` desynchronizes pane alignment and collides with Monaco's internal diff alignment zones.

### Design & canonical changes

1. **O(n) hunk patching (`shared/review-hunk.ts`):**
   - Keep `shared/line-diff.ts` for live editor gutter paint and `electron/worldlines/export.ts` for patch export.
   - Read exact hunks directly from Monaco's `editor.getLineChanges()` (`ILineChange` in `monaco-editor` 0.56), assigning each hunk a deterministic content hash over its original + modified line slices.
   - Implement `applyHunkReplacement(baseline: string, current: string, hunkSpec, direction: "revert" | "accept")` in `shared/review-hunk.ts` as an **O(n)** slice replacement (no `O(m*n)` LCS matrix, no 2,000-line cap), preserving `\r\n` / `\n` and trailing-newline fidelity and failing closed if the hunk hash no longer matches.
2. **Side-by-side-safe Hunk UI (`src/review-diff.ts`, `src/review.ts`):**
   - Expose typed diff-navigation and hunk-overlay hooks on `ReadOnlyReviewDiff` (disabled for `showCandidateDiff` and `showABDiff`).
   - Instead of mutating `ViewZones`, position a lightweight floating hunk action bar (*Revert hunk* · *Accept hunk*) anchored using `getModifiedEditor().getTopForLineNumber(...)` updated on `onDidUpdateDiff` and `onDidScrollChange`. Wire `Alt+Up` / `Alt+Down` to `editor.goToDiff("previous" | "next")`.
3. **Lease-safe main baseline & review state (`electron/main.ts`, `electron/main/change-review.ts`):**
   - Change `inst.baselineStates` to `Map<string, string | null>` where explicit `null` means *"unanchored by partial hunk accept"*. `recordModified()` checks `!inst.baselineStates.has(p)` (only re-anchoring `undefined`, never explicit `null`), so accepted hunks survive subsequent edits and full-file revert restores to the partially-accepted baseline rather than the pre-accept store blob.
   - **Accept hunk (`review:accept-hunk`):** computes `nextBaseline = applyHunkReplacement(baseline, current, hunk, "accept")`, stores it via `setBaseline(inst, p, nextBaseline)` (preserving `MAX_BASELINE_BYTES` accounting), sets `inst.baselineStates.set(p, null)`, and deletes `p` from `inst.modified` / clears baseline if `nextBaseline === diskText`.
   - **Revert hunk (`review:revert-hunk`):** acquires `acquireWriteLease(inst.workspaceId, "revert:<uuid>", 0)`, verifies `sourceAdmissions.writerAt(root)` and `inst.reviewStates.get(p)`, computes `nextDisk = applyHunkReplacement(baseline, diskText, hunk, "revert")`, calls `revertReviewedFile(root, p, expected, nextDisk)`, and refreshes `inst.reviewStates.set(p, (await readPromotionEntry(p)).state)` (or calls `deleteBaseline` if `nextDisk === baseline`).
4. **Diff-driven commit message drafting (`review:suggest-commit`):**
   - **Rust `core/` repo log (`core/src/repo.rs`, `core/src/main.rs`, `electron/worldline-git/git-reads.ts`):** add `op_repo_log` using `git2::Repository::revwalk()` to read up to the last 5 commit `summary()` strings (zero `git` CLI).
   - **Headless single-shot completion (`agent-core/main.ts`):** expose `--complete` reading JSON `{ system, prompt }` from `stdin`, calling the existing tool-free `completeText()` helper (`agent-core/main.ts`) routed through `summaryRoute` (`DEFAULT_MODELS[provider].summary` with fallback to active `route`), writing the completion to `stdout` and exiting.
   - **Main helper (`electron/commit-message.ts`):** builds a bounded diff summary (`<= 24 KiB` across modified files / worldline changes via `unifiedFileDiff` for bounded files or `core/` diff) plus recent commit subjects, spawns `agent-core` with `ELECTRON_RUN_AS_NODE=1` and piped stdio (same pattern as `electron/subagents.ts`, 15s timeout, cancelable), and returns editable `{ subject, body }` to Change Review and Worldlines Export. Only copies or pastes the commit command to the terminal; never runs `git commit`.

### Verification

- Unit tests: `tests/unit/shared/review-hunk.test.ts` (single/multi-hunk, pure insertion/deletion `endLine === 0`, CRLF/LF, missing trailing newline, stale hash fail-closed) and `tests/unit/electron/review-hunk-state.test.ts` (`baselineStates` `null` sentinel vs `recordModified`, `reviewStates` refresh on consecutive hunk reverts).
- `cargo test --manifest-path core/Cargo.toml`: `op_repo_log` on empty and multi-commit repos.
- Headless unit test for `--complete` + E2E test reverting 1 of 2 hunks in `ReviewView`.

---

## 4. Direct Intake from GitHub Issues & PRs

### Problem & current audit findings

- `applyPlanMessage()` (`electron/main.ts`) assigns `inst.plan = tasks` on every `/plan` turn, wiping any externally added rows.
- `parseRosterPlan()` (`electron/terminal-roster.ts`) keeps only `{ text, paths, state, dispatchResult, candidate }`, rejects `\n`/`\t` (`[\x00-\x1f]`), and enforces `MAX_PLAN_TASK_TEXT = 500`.
- `looksLikePath()` (`electron/plan-board.ts`) treats any token containing `/` (such as `owner/repo#123` or `feat/auth`) as a file path, while `pickScopedDispatchTasks()` skips tasks with `paths.length === 0` and `taskIsComplete()` always returns `false` when `paths.length === 0`.
- `Cmd+K` (`src/quick-open.ts` `"actions"`) performs synchronous in-memory filtering, and `#plan-panel` collapses when `plan.length === 0` (`src/main/activity-pane.ts`).
- `core/src/repo.rs` has no remote query, `this.paths.warmHostPath()` (`electron/path-lookup.ts`) is lazy, and Electron `net.fetch` honors macOS system proxies unlike Node `fetch`.

### Design & canonical changes

1. **Repo remote discovery (`core/src/repo.rs`, `electron/worldline-git/git-reads.ts`):**
   - Add `op_git_remotes` using `git2::Repository::remotes()` / `find_remote("origin")` to extract GitHub `owner/repo` from HTTPS/SSH remotes without invoking `git` CLI.
2. **GitHub API & auth intake (`electron/github-intake.ts`):**
   - Accepts full GitHub Issue/PR URLs or `#123` (resolved via `op_git_remotes`).
   - Resolves auth lazily: `GITHUB_TOKEN` / `GH_TOKEN` env first, else `await this.paths.warmHostPath()` + bounded `execFile(ghPath, ["auth", "token"])` (`timeout: 3000`, env `{ ...filterAgentEnvironment(process.env), PATH: this.paths.hostPathEnv() }`, cached briefly in memory only). Public repos fall back to unauthenticated requests with actionable rate-limit/auth errors.
   - Uses Electron `net.fetch` against GitHub REST/GraphQL APIs (respecting OS proxy settings).
   - Strips `\x00-\x1f` / ANSI / OSC sequences and bounds extracted payload (`<= 16 KiB` total, `<= 15` comments/review threads).
3. **IPC & UI entry points (`shared/commands.ts`, `src/index.html`, `src/main/activity-pane.ts`):**
   - Register a renderer command in `shared/commands.ts` (*"Import from GitHub Issue / PR…"*, visible in `Cmd+K`) plus a header button in `#plan-panel .panel-header` (kept accessible even when `plan.length === 0`). Both open a dedicated async intake modal rather than blocking `QuickOpen` synchronous filtering.
   - IPC (`window.termina`):
     - `github:fetch` `(projectId: string, refOrUrl: string)` -> `{ ok: true; bundle: GithubIntakeBundle } | { ok: false; error: string; needsAuth?: boolean }`
     - `github:send-to-terminal` `(terminalId: string, bundleId: string, instruction?: string)`
     - `github:import-to-plan` `(terminalId: string, bundleId: string, selectedIndices: number[])`
4. **Plan Board coexistence & path hygiene (`electron/plan-board.ts`, `electron/terminal-roster.ts`, `electron/main.ts`):**
   - Fix `looksLikePath()` to reject `owner/repo#123` references before path extraction, and validate extracted candidate paths against existing project files during import.
   - **General issues without concrete repo file paths** default to **Send to active agent terminal** (prompting `/plan` if desired) wrapped in `<github_context untrusted="true" kind="issue|pr" ref="owner/repo#N">...</github_context>`.
   - **PR review threads and path-scoped checklists** import cleanly into `inst.plan` (converting `\n`/`\t` to spaces, clamping to `MAX_PLAN_TASK_TEXT = 500`, targeting a persistent primary non-worker agent terminal satisfying `planOwnerError()`, or spawning one).
   - Add optional `source?: { kind: "github"; ref: string; url: string }` to `PlanTask`, persist/restore it in `electron/terminal-roster.ts` + `restoreProjectTerminals()`, and preserve `source`-tagged tasks when `applyPlanMessage()` runs (only clearing on explicit `/clear` or `/new`, calling `savePlanRoster(inst)` on `/clear` too).

### Verification

- `cargo test --manifest-path core/Cargo.toml`: `op_git_remotes` parsing SSH and HTTPS remotes.
- Unit tests (`tests/unit/electron/github-intake.test.ts`, `tests/unit/electron/plan-board.test.ts`): URL/ref parsing, ANSI/control stripping, `looksLikePath()` ignoring `owner/repo#123`, `source` persistence in `terminal-roster.ts`, preservation across `applyPlanMessage()`.

---

## 5. Termina CLI Subcommands

### Problem & current audit findings

- `bin/termina` is a fire-and-forget launcher calling `open -a` / `second-instance`, with no stdout/exit-code channel.
- `parseTargetCwdFromArgv` (`electron/cli-install.ts`) and `open-file` (`electron/main.ts`) flatten every file path via `dirname(file)`, so `termina open /repo/src/app.ts:42` would erroneously open `/repo/src` as a separate project instead of opening `src/app.ts:42` in `/repo`.
- `runVerify(ownerId)` is fire-and-forget and `workOverview` / `verifyReport` (`electron/main/work-summary.ts`, `electron/main.ts`) filter results to `type === "agent"`.
- `prepareBin()` (`scripts/prepare-resources.ts`) currently stages only `bin/termina`.

### Design & canonical changes

1. **Authenticated local CLI control server (`electron/cli-server.ts`):**
   - Separate from `HookServer` (`electron/external-cli/hook-server.ts`) and strictly minimal-privilege (never exposes sidecars, write leases, or `core/` protocol).
   - Listens on a mode `0o600` Unix domain socket in `userDataDir` (`cli-control-<pid>.sock`, using a `0o700` `tmpdir` fallback if path length exceeds 100 bytes), and atomically writes `cli-control.json` (`0o600` via `durableAtomicWrite`) containing `{ pid, socketPath, token }`, unlinked on `dispose()`.
   - Line-delimited JSON request/response (`MAX_CLI_MESSAGE_BYTES = 64 KiB`, read timeout).
2. **Strict environment & sandbox separation (`electron/main.ts`, `electron/terminal-runtime.ts`, `electron/sandbox.ts`):**
   - Inject `TERMINA_CLI_SOCK`, `TERMINA_CLI_TOKEN`, and `TERMINA_TERMINAL_GENERATION` **only** into primary `agent` and `shell` PTY environments (`TERMINA_TERMINAL_ID` is already set).
   - **Never** inject CLI socket/token variables into Worldline candidate sandboxes or `verifyEnv()`; `buildSandboxProfile()` (`electron/sandbox.ts`) also already blocks candidate reads/writes on `userDataDir`.
3. **Fast CLI binary packaging (`bin/termina`, `scripts/bundle-defs.ts`, `scripts/build.ts`, `scripts/prepare-resources.ts`):**
   - Bundle a small CLI client `resources/bin/termina-cli.mjs` via `scripts/bundle-defs.ts` + `scripts/build.ts` and stage it alongside `bin/termina` in `prepareBin()`.
   - When `bin/termina` receives a subcommand (`open | verify | preview | attention`), execute `resources/bin/termina-cli.mjs` using Termina's bundled `node` (`<resources>/node/bin/node`, falling back to `node` on `PATH` in dev) for sub-50 ms latency and real `stdout`/`stderr`/exit codes. Existing positional `termina [path]` launch behavior stays intact.
4. **Subcommand contracts:**
   - `termina open <file[:line[:col]]> [--no-focus]`: checks literal path existence before parsing trailing `:line[:col]`, matches the longest open project `canonicalRoot` containing the file (or opens the project root if unopened), focuses unless `--no-focus`, and sends a new main->renderer push IPC `editor:open-file` (`{ projectId, workspaceId, path, line, column }`) routed to `openFileSmart()` (`src/main.ts`, `EditorManager.openFile()` in `src/editor.ts`).
   - `termina verify [--wait] [--json]`: resolves target terminal/project (`TERMINA_TERMINAL_ID` -> `cwd` project prefix -> `activeProjectId`), selects an `agent` terminal in that project (failing clearly if none exists so `verifyReport` / `workOverview` stay valid), and when `--wait` is passed awaits a completion listener wired into `runVerify()` returning real exit codes (`0` pass, `1` fail, `2` timeout/cancelled/error).
   - `termina preview <url>`: forwards to `electron/web-preview.ts` enforcing the same localhost origin allowlist.
   - `termina attention [--json]`: awaits `this.initialRestorePromise` (matching `work:overview` in `electron/main.ts`) and returns `this.workOverview()`.

### Verification

- Unit tests (`tests/unit/electron/cli-server.test.ts`): invalid token rejection, 64 KiB cap, clean teardown, `file:line:col` parsing (including files containing `:`), longest-prefix project matching, localhost validation on `preview`, real exit codes on `verify --wait`.
- Extend `tests/unit/scripts/prepare-bin.test.ts` to verify `termina-cli.mjs` staging alongside `bin/termina`.

---

## 6. Attention Notifications (6A) & Lightweight Remote Companion (6B)

### 6A. Native Attention Notifications (`electron/attention-notifier.ts`)

#### Findings & design
- **Single transition funnel:** Consolidate the 6 `verify:state` push sites in `electron/main.ts` behind one `setVerifyState()` helper, and subscribe `electron/attention-notifier.ts` to:
  1. `foldActivity()` (`electron/main.ts` -> `electron/agent-activity.ts`) for transitions into `blocked` (`permission-required`, `stalled`, `tool-error-loop`, `lease-wait`, `exited-mid-run`).
  2. `setVerifyState()` for `pass` / `fail` / `timeout`.
  3. Dispatch completion (`settle` / exit) when `notifyOnTaskDone` is enabled.
- **Anti-spam & E2E suppression:**
  - Suppress OS `Notification` when `win.isFocused()` (if `notifyOnlyWhenUnfocused` is true) or when `TERMINA_E2E_HIDDEN` / `NODE_ENV === "test"` is set.
  - Deduplicate by `intervention.requestId` and enforce a 15 s cooldown per `(terminalId, reason)`.
  - Clicking the notification calls `this.focusWindow()` first, then triggers the same target resolution as `inspectWorkAttention(id)`.
- **Flat preferences (`shared/preferences.ts`, `electron/preferences.ts`, `src/settings.ts`):** Because `normalizeUserPreferencePatch()` validates patches without merging existing state and `commitPreferencePatch()` uses a shallow spread, add **flat** keys to `AppPreferences` and `USER_PATCH_KEYS` rather than nested objects:
  - `notifyOnBlocked: true`
  - `notifyOnVerify: true`
  - `notifyOnTaskDone: false`
  - `notifyOnlyWhenUnfocused: true`

### 6B. Lightweight Remote Companion (`electron/companion-server.ts`)

#### Critical blockers resolved
1. **Programmatic intervention resolution (never PTY stdin):** Today `ApprovalPicker` (`agent-core/main/approval.ts`) resolves only via TUI stdin (`isApprovalAnswer` in `agent-core/subagents/permission.ts`), different prompts require different `/approve` verbs (`/approve once`, `/approve desktop-input`, `/approve browser-origin`, `/approve protected`, `/approve deny`), `AgentIntervention` (`shared/types.ts`) omits prompt text and choices, and injecting `/approve ...` into PTY stdin suffers draft concatenation and TOCTOU races.
   - **Fix:** Extend sidecar `intervention_requested` (`agent-core/main/approval.ts`, `electron/sidecar/parse.ts`, `shared/types.ts`) with `{ promptSummary: string; choices: Array<{ id: string; label: string; command: string }>; resolvableRemotely: boolean }`. Add a `requestId`-bound control message from `main` -> `agent-core` observed by `ApprovalPicker` alongside TUI stdin; if `requestId` is stale or no longer active, fail closed (`409 Conflict`).
   - External CLIs (`electron/external-cli/activity.ts`) report `resolvableRemotely: false` (read-only in Companion).
   - **Lease boundary preserved:** Keep `TerminalRuntime.admitMutation()` unchanged (`rendererAttached && !windowClosing`). Remote Companion approves/interacts while the desktop Termina app window stays open (even unfocused/minimized); if the desktop window is closed, Companion rejects remote approval and tells the user to reopen the desktop window.
2. **Structured terminal summary (no raw VT100 ring buffer):** `PtyEgressScheduler` (`electron/pty-egress.ts`) discards ACKed chunks and `agent-core/tui/app.ts` emits full-screen ANSI cursor redraws. `GET /api/terminals/:id/summary` instead projects structured sidecar/timeline entries (recent tool calls, prompts, errors, verify state, active intervention, modified file list) without exposing sidecar paths, leases, or raw PTY redraw garbage.

#### Server, auth & surface
- **Opt-in & transport:** Controlled by flat preferences `companionEnabled: false`, `companionBindMode: "loopback" | "tailscale"` (`"loopback"` default), `companionPort` (ephemeral/configured). Binds `127.0.0.1` by default for `tailscale serve`, with optional detection of local Tailscale `100.64.0.0/10` interface.
- **Minimal-privilege PWA + SSE:** Serves a bundled `< 50 KiB` static UI (`resources/companion/`, zero external CDN scripts) and `GET /api/events` (SSE backed by `workOverview()` + `attention-notifier` transitions).
- **Pairing & session security:**
  - Enabling pairing mints a single-use 2-minute code + QR payload (`POST /api/pair`, rate-limited 5 attempts / 5 min).
  - Exchanges for a 256-bit random token stored **only in main-process memory** in v1 (avoiding `safeStorage` macOS Keychain prompts on unsigned dev builds) in an `HttpOnly; SameSite=Strict` cookie.
  - Strict `Origin` validation on all `POST` endpoints, `X-Frame-Options: DENY`, `CSP: default-src 'self'`, and a one-click **"Revoke all remote devices"** action in Settings that clears all tokens and closes active SSE streams immediately.
- **Endpoints in v1:** `GET /api/attention`, `GET /api/terminals/:id/summary`, `POST /api/interventions/:requestId/resolve` (checked against `terminalId`, `generation`, and `requestId`), `POST /api/terminals/:id/prompt` (`agent` tabs when `idle` only), `POST /api/terminals/:id/verify`. Explicitly out of scope in v1: full interactive mobile terminal, file editing, worldline candidate mutations, or arbitrary shell execution.

### Verification

- `tests/unit/electron/attention-notifier.test.ts`: transitions, focus suppression, E2E suppression, 15 s cooldown, `requestId` deduplication, click-to-focus.
- `tests/unit/electron/companion-server.test.ts` + `agent-core` unit tests for `ApprovalPicker` control resolution: pairing TTL & rate-limit, Origin/CSRF rejection, immediate session revocation, `requestId`/generation mismatch failing closed, external CLI marked `resolvableRemotely: false`, structured summary free of internal paths/secrets.
