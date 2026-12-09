import { test, expect } from "./fixtures.ts";

test.describe("Termina Desktop Application Smoke Test", () => {
  test("launches Electron, hides splash, and renders project bar and explorer", async ({ page }) => {
    // Splash screen should be dismissed once the application is ready
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    // The main shell should be visible; Files starts collapsed behind its topbar button
    await expect(page.locator("#app")).toBeVisible();
    await expect(page.locator("#project-bar")).toBeVisible();
    await expect(page.locator("#explorer")).toBeHidden();
    await expect(page.locator("#terminal-container")).toBeVisible();

    await page.locator("#btn-topbar-explorer").click();
    await expect(page.locator("#explorer")).toBeVisible();
    await expect(page.locator("#explorer-tree")).toBeVisible();
  });

  test("renders the explorer tree with initial project files", async ({ page }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    await page.locator("#btn-topbar-explorer").click();
    const explorerTree = page.locator("#explorer-tree");
    await expect(explorerTree).toBeVisible();

    // Verify initial project files appear in the explorer
    await expect(explorerTree.getByText("greeting.ts")).toBeVisible({ timeout: 10_000 });
    await expect(explorerTree.getByText("hello.txt")).toBeVisible({ timeout: 10_000 });
  });

  test("clicking a file in the explorer opens it in an editor tab", async ({ page }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    await page.locator("#btn-topbar-explorer").click();
    const greetingItem = page.locator("#explorer-tree").getByText("greeting.ts");
    await expect(greetingItem).toBeVisible({ timeout: 10_000 });
    await greetingItem.click();

    // The tab should now be created in the editor tab bar
    const editorTab = page.locator(".editor-tab").getByText("greeting.ts");
    await expect(editorTab).toBeVisible({ timeout: 10_000 });
  });

  test("keeps topbar omnibar centered and truncates long branch tags", async ({ page }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });
    await page.setViewportSize({ width: 1280, height: 800 });

    const metrics = await page.evaluate(() => {
      const topbar = document.getElementById("topbar")!;
      const omnibar = document.getElementById("btn-topbar-omnibar")!;
      const meta = document.getElementById("topbar-project-meta")!;
      const topbarRect = topbar.getBoundingClientRect();
      const beforeRect = omnibar.getBoundingClientRect();

      meta.hidden = false;
      meta.textContent = "feature/very-long-branch-name-that-used-to-push-omnibar-right";
      const afterMetaRect = meta.getBoundingClientRect();
      const afterRect = omnibar.getBoundingClientRect();

      const topbarCenter = topbarRect.left + topbarRect.width / 2;
      const beforeCenter = beforeRect.left + beforeRect.width / 2;
      const afterCenter = afterRect.left + afterRect.width / 2;
      return {
        beforeOffset: Math.abs(beforeCenter - topbarCenter),
        afterOffset: Math.abs(afterCenter - topbarCenter),
        shift: Math.abs(afterCenter - beforeCenter),
        metaWidth: afterMetaRect.width,
        metaOverflow: meta.scrollWidth > meta.clientWidth,
      };
    });

    expect(metrics.shift).toBeLessThan(1.5);
    expect(metrics.beforeOffset).toBeLessThan(2);
    expect(metrics.afterOffset).toBeLessThan(2);
    expect(metrics.metaWidth).toBeLessThanOrEqual(161);
    expect(metrics.metaOverflow).toBe(true);
  });
});
