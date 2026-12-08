import { test, expect } from "./fixtures.ts";

test.describe("Settings & Preferences E2E", () => {
  test("opens settings modal and lists categories", async ({ page }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    // Open settings modal
    await page.evaluate(() => (window as any).__openSettings());
    const modal = page.locator(".settings-modal");
    await expect(modal).toBeVisible();

    // Check General is selected by default
    const activeNav = modal.locator(".settings-nav-item.active");
    await expect(activeNav).toHaveText("General");

    // Close settings modal
    await modal.locator(".settings-close").click();
    await expect(modal).toBeHidden();
  });

  test("applies and persists theme changes", async ({ page }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    await page.evaluate(() => (window as any).__openSettings());
    const modal = page.locator(".settings-modal");
    await expect(modal).toBeVisible();

    await modal.locator(".settings-nav-item", { hasText: "Appearance" }).click();

    // Click light theme card
    const lightThemeCard = modal.locator('.settings-theme-card[data-theme="light"]');
    await lightThemeCard.click();

    // The document element theme attribute updates
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    // Close and reopen to verify persistence
    await modal.locator(".settings-close").click();
    await expect(modal).toBeHidden();

    await page.evaluate(() => (window as any).__openSettings());
    await page.locator(".settings-modal .settings-nav-item", { hasText: "Appearance" }).click();
    await expect(page.locator('.settings-theme-card[data-theme="light"]')).toHaveClass(/selected/);

    // Reset to default
    await page.locator(".settings-reset").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.locator(".settings-close").click();
  });

  test("navigates to keyboard shortcuts and lists options", async ({ page }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    await page.evaluate(() => (window as any).__openSettings());
    const modal = page.locator(".settings-modal");
    await expect(modal).toBeVisible();

    // Click keyboard shortcuts category
    const keyboardNav = modal.locator(".settings-nav-item").nth(2);
    await keyboardNav.click();

    // Shortcuts should be visible
    const shortcutRows = modal.locator(".settings-shortcut-row");
    await expect(shortcutRows.first()).toBeVisible();
    const count = await shortcutRows.count();
    expect(count).toBeGreaterThanOrEqual(30);

    await modal.locator(".settings-close").click();
  });

  test("font family swap reaches chrome telemetry", async ({ page }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    await page.evaluate(() => (window as any).__openSettings());
    const modal = page.locator(".settings-modal");
    await expect(modal).toBeVisible();

    await modal.locator(".settings-nav-item", { hasText: "Appearance" }).click();

    const fontBefore = await page.evaluate(() => {
      const statusbar = document.querySelector("#statusbar");
      return statusbar ? getComputedStyle(statusbar).fontFamily : null;
    });
    expect(fontBefore).toContain("Departure Mono");

    await modal.locator(".settings-font-family select").selectOption("Menlo");

    await expect.poll(() => page.evaluate(() => {
      const statusbar = document.querySelector("#statusbar");
      return statusbar ? getComputedStyle(statusbar).fontFamily : null;
    }), { timeout: 5_000 }).toContain("Menlo");

    // Reset restores the default chrome font.
    await modal.locator(".settings-reset").click();
    await expect.poll(() => page.evaluate(() => {
      const statusbar = document.querySelector("#statusbar");
      return statusbar ? getComputedStyle(statusbar).fontFamily : null;
    }), { timeout: 5_000 }).toContain("Departure Mono");
    await modal.locator(".settings-close").click();
  });

  test("traps Tab inside the settings modal", async ({ page }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    await page.evaluate(() => (window as any).__openSettings());
    const modal = page.locator(".settings-modal");
    await expect(modal).toBeVisible();

    const focusInsideModal = () => page.evaluate(() => {
      const modalEl = document.querySelector(".settings-modal");
      const active = document.activeElement;
      return !!modalEl && !!active && modalEl.contains(active);
    });

    // Walk well past the focusable count in both directions: focus must never
    // leave for the background tree or editor.
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press("Tab");
      expect(await focusInsideModal()).toBe(true);
    }
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press("Shift+Tab");
      expect(await focusInsideModal()).toBe(true);
    }

    await modal.locator(".settings-close").click();
    await expect(modal).toBeHidden();
  });

  test("general section toggles agent file auto-open and persists it", async ({ page }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    await page.evaluate(() => (window as any).__openSettings());
    const modal = page.locator(".settings-modal");
    await expect(modal).toBeVisible();

    const toggle = modal.locator(".settings-check-row", { hasText: "Open files the agent edits" }).locator("input");
    await expect(toggle).toBeChecked();

    await toggle.uncheck();
    await expect.poll(() => page.evaluate(() => (window as any).termina.getPreferences().then((p: any) => p.autoOpenAgentFiles)), { timeout: 5_000 }).toBe(false);

    await modal.locator(".settings-close").click();
    await expect(modal).toBeHidden();

    await page.evaluate(() => (window as any).__openSettings());
    await expect(page.locator(".settings-modal .settings-check-row", { hasText: "Open files the agent edits" }).locator("input")).not.toBeChecked();

    // Restore the default for later suites.
    await page.locator(".settings-modal .settings-check-row", { hasText: "Open files the agent edits" }).locator("input").check();
    await expect.poll(() => page.evaluate(() => (window as any).termina.getPreferences().then((p: any) => p.autoOpenAgentFiles)), { timeout: 5_000 }).toBe(true);
    await page.locator(".settings-modal .settings-close").click();
  });
});
