import { test, expect } from "./fixtures.ts";

test.describe("Privileged Renderer IPC Navigation Isolation", () => {
  test("trusted application window exposes the typed bridge", async ({ page }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    const status = await page.evaluate(() => ({
      hasBridge: typeof (window as any).termina === "object",
      canList: typeof (window as any).termina?.projectList === "function",
    }));

    expect(status.hasBridge).toBe(true);
    expect(status.canList).toBe(true);
  });

  test("same-origin renderer reload preserves the trusted bridge and rehydrates", async ({ page }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    const initialProjects = await page.evaluate(async () => {
      (window as any).__beforeReload = true;
      return await (window as any).termina.projectList();
    });
    expect(Array.isArray(initialProjects)).toBe(true);

    await page.evaluate(() => {
      window.location.reload();
    });

    await page.waitForFunction(() => (window as any).__beforeReload === undefined, undefined, { timeout: 15_000 });
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    const reloaded = await page.evaluate(async () => {
      const termina = (window as any).termina;
      const projects = typeof termina?.projectList === "function" ? await termina.projectList() : null;
      const bar = document.getElementById("project-bar");
      return {
        hasBridge: typeof termina === "object",
        projectsIsArray: Array.isArray(projects),
        projectBarVisible: Boolean(bar && bar.offsetParent !== null),
      };
    });

    expect(reloaded.hasBridge).toBe(true);
    expect(reloaded.projectsIsArray).toBe(true);
    expect(reloaded.projectBarVisible).toBe(true);
  });

  test("foreign page navigation cannot invoke privileged IPC", async ({ page }) => {
    await expect(page.locator("#splash")).toBeHidden({ timeout: 15_000 });

    const foreignUrl = `data:text/html,${encodeURIComponent(
      "<title>foreign</title><script>window.__foreignLoaded = true;</script>",
    )}`;

    // Only the navigation itself may fail closed (blocked by main's
    // will-navigate prevention). The bridge assertions below run outside the
    // catch: once navigation succeeds, a remaining bridge must fail the test,
    // never pass it.
    let blockedError: unknown = null;
    try {
      await page.goto(foreignUrl, { timeout: 3_000 });
    } catch (err) {
      blockedError = err;
    }
    if (blockedError !== null) {
      // Fail closed: the abort must be main's prevention (net::ERR_ABORTED),
      // not a timeout or crash. The abort detaches Playwright's CDP session
      // as a side effect, so the intactness check uses only non-CDP state:
      // the window never left the app document.
      expect(String(blockedError)).toContain("net::ERR_ABORTED");
      expect(page.isClosed()).toBe(false);
      expect(page.url()).not.toContain("data:text/html");
      return;
    }

    const foreign = await page.evaluate(() => ({
      loaded: (window as unknown as Record<string, unknown>).__foreignLoaded === true,
      bridge: typeof (window as unknown as Record<string, unknown>).termina,
    }));
    expect(foreign.loaded).toBe(true);
    expect(foreign.bridge).toBe("undefined");
  });
});
