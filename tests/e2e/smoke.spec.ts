import { test, expect } from "./fixtures.ts";

test.describe("Selt Desktop Application Smoke Test", () => {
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

  test("hides the projects sidebar, panel toggles, and swaps empty-state actions to Open project when no project is open", async ({ page, projectRoot }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });
    const [initial] = await page.evaluate(() => window.selt.projectList());
    expect(initial).toBeTruthy();

    await page.locator("#btn-topbar-explorer").click();
    await page.locator("#btn-topbar-editor").click();
    await expect(page.locator("#project-bar")).toBeVisible();
    await expect(page.locator("#explorer")).toBeVisible();
    await expect(page.locator("#right-pane")).toBeVisible();
    await expect(page.locator("#btn-topbar-explorer")).toBeVisible();
    await expect(page.locator("#btn-topbar-editor")).toBeVisible();
    await expect(page.locator("#btn-min-explorer")).toBeVisible();
    await expect(page.locator("#btn-min-terminal")).toBeVisible();
    await expect(page.locator("#btn-min-editor")).toBeVisible();
    await expect(page.locator("#btn-open-preview")).toBeVisible();
    await expect(page.locator("#btn-new-terminal")).toBeVisible();

    expect(await page.evaluate((id) => window.selt.projectClose(id), initial!.id)).toMatchObject({ ok: true });

    await expect(page.locator("#project-bar")).toBeHidden();
    await expect(page.locator("#explorer")).toBeHidden();
    await expect(page.locator("#right-pane")).toBeHidden();
    await expect(page.locator("#btn-topbar-explorer")).toBeHidden();
    await expect(page.locator("#btn-topbar-editor")).toBeHidden();
    await expect(page.locator("#btn-min-explorer")).toBeHidden();
    await expect(page.locator("#btn-min-terminal")).toBeHidden();
    await expect(page.locator("#btn-min-editor")).toBeHidden();
    await expect(page.locator("#btn-open-preview")).toBeHidden();
    await expect(page.locator("#btn-new-terminal")).toBeHidden();
    await expect(page.locator("#terminal-empty")).toBeVisible();
    await expect(page.locator("#terminal-empty-welcome")).toBeVisible();
    await expect(page.locator("#terminal-empty-terminal")).toBeHidden();
    await expect(page.locator("#terminal-empty-welcome .empty-logo")).toBeVisible();
    await expect(page.locator("#terminal-empty-welcome .empty-title")).toHaveText("Selt");
    await expect(page.locator("#terminal-empty-welcome .empty-hints")).toBeVisible();
    await expect(page.locator("#btn-empty-open-project")).toBeVisible();
    await expect(page.locator("#btn-empty-open-project")).toHaveText("Open folder");
    await expect(page.locator("#btn-empty-create-agent")).toBeHidden();
    await expect(page.locator("#btn-empty-open-shell")).toBeHidden();

    // Compact viewport: CTA stays visible inside the container without horizontal overflow.
    await page.setViewportSize({ width: 480, height: 320 });
    const compact = await page.evaluate(() => {
      const container = document.getElementById("terminal-container")!.getBoundingClientRect();
      const empty = document.getElementById("terminal-empty")!;
      const btn = document.getElementById("btn-empty-open-project")!.getBoundingClientRect();
      return {
        scrollWidth: empty.scrollWidth,
        clientWidth: empty.clientWidth,
        btnVisible: btn.width > 0 && btn.height > 0 && btn.left >= container.left - 1 && btn.right <= container.right + 1 && btn.top >= container.top - 1 && btn.bottom <= container.bottom + 1,
      };
    });
    expect(compact.scrollWidth).toBeLessThanOrEqual(compact.clientWidth + 1);
    expect(compact.btnVisible).toBe(true);
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.evaluate((cwd) => window.selt.projectOpenPath(cwd), projectRoot);
    await expect(page.locator("#project-bar")).toBeVisible();
    await expect(page.locator("#btn-topbar-explorer")).toBeVisible();
    await expect(page.locator("#btn-topbar-editor")).toBeVisible();
    await expect(page.locator("#btn-min-terminal")).toBeVisible();
    await expect(page.locator("#btn-new-terminal")).toBeVisible();
    await expect(page.locator("#terminal-empty")).toBeHidden();
  });
});
