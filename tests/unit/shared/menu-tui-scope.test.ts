import { describe, it, expect } from "vitest";
import { isTuiOwnedShortcut } from "../../../shared/commands.ts";

/**
 * Menu accelerator scoping for the core TUI (issue #68): a focused core
 * terminal owns Ctrl+P (next model) and Ctrl+R (history search). The menu
 * blanks those accelerators and the renderer lets them fall through to the
 * pty, so /help no longer lies on Windows/Linux. These are the pure,
 * importable pieces; electron/main.ts and src/main.ts wiring is probed in
 * tests/unit/electron/menu-tui-scope.test.ts and tests/unit/ui/.
 */
describe("isTuiOwnedShortcut", () => {
  it("owns the resolved Ctrl+P and Ctrl+R chords", () => {
    expect(isTuiOwnedShortcut("Ctrl+P")).toBe(true);
    expect(isTuiOwnedShortcut("Ctrl+R")).toBe(true);
  });

  it("matches case-insensitively", () => {
    expect(isTuiOwnedShortcut("ctrl+p")).toBe(true);
    expect(isTuiOwnedShortcut("CTRL+R")).toBe(true);
  });

  it("yields every other chord to the menu", () => {
    for (const chord of ["Cmd+P", "Cmd+R", "Ctrl+Shift+P", "Ctrl+Q", "Ctrl+L", "F5", "Ctrl+Tab", ""]) {
      expect(isTuiOwnedShortcut(chord)).toBe(false);
    }
  });

  it("covers the platform-resolved defaults: CmdOrCtrl is Ctrl off macOS, Cmd on it", () => {
    const resolve = (value: string, isMac: boolean): string =>
      value.replace("CmdOrCtrl", isMac ? "Cmd" : "Ctrl");
    expect(isTuiOwnedShortcut(resolve("CmdOrCtrl+P", false))).toBe(true);
    expect(isTuiOwnedShortcut(resolve("CmdOrCtrl+R", false))).toBe(true);
    expect(isTuiOwnedShortcut(resolve("CmdOrCtrl+P", true))).toBe(false);
    expect(isTuiOwnedShortcut(resolve("CmdOrCtrl+R", true))).toBe(false);
  });
});

