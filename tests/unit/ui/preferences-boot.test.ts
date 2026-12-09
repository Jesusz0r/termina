import { describe, expect, it, vi } from "vitest";
import { defaultAppPreferences } from "../../../shared/types.ts";
import { PREFS_BOOT_ATTEMPTS, loadPreferencesWithRetry } from "../../../src/preferences-boot.ts";

describe("loadPreferencesWithRetry", () => {
  it("returns normalized prefs on the first success", async () => {
    const getPreferences = vi.fn(async () => ({ theme: "light" }));
    const result = await loadPreferencesWithRetry(getPreferences, { sleep: async () => undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.preferences.theme).toBe("light");
    expect(result.preferences.editorFontSize).toBe(defaultAppPreferences().editorFontSize);
    expect(getPreferences).toHaveBeenCalledTimes(1);
  });

  it("retries after failure and succeeds within the bound", async () => {
    const getPreferences = vi.fn()
      .mockRejectedValueOnce(new Error("ipc timeout"))
      .mockRejectedValueOnce(new Error("ipc timeout"))
      .mockResolvedValueOnce({ theme: "atom" });
    const sleep = vi.fn(async () => undefined);
    const result = await loadPreferencesWithRetry(getPreferences, { sleep });
    expect(result).toEqual({ ok: true, preferences: expect.objectContaining({ theme: "atom" }) });
    expect(getPreferences).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("does not substitute defaults after the bound is exhausted", async () => {
    const getPreferences = vi.fn(async () => {
      throw new Error("ipc timeout");
    });
    const sleep = vi.fn(async () => undefined);
    const result = await loadPreferencesWithRetry(getPreferences, { sleep });
    expect(result).toEqual({ ok: false, error: "ipc timeout" });
    expect(getPreferences).toHaveBeenCalledTimes(PREFS_BOOT_ATTEMPTS);
    expect(sleep).toHaveBeenCalledTimes(PREFS_BOOT_ATTEMPTS - 1);
  });

  });

